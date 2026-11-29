import io
import logging
import os
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Literal

from docx import Document as WordDocument
from dotenv import load_dotenv
from fastapi import BackgroundTasks, Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
import httpx
from openai import APIConnectionError, APIStatusError, AuthenticationError, OpenAI, OpenAIError, RateLimitError
from pypdf import PdfReader
from pypdf.errors import PdfReadError
from postgrest.exceptions import APIError
from pydantic import BaseModel, Field
from supabase import Client, create_client
from supabase_auth.errors import AuthError

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), ".env"))

app = FastAPI(title="Casework AI API", version="0.1.0")
logger = logging.getLogger(__name__)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.getenv("FRONTEND_ORIGIN", "http://localhost:3000")],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def setting(name: str) -> str:
    value = os.getenv(name)
    if not is_configured_value(value):
        raise HTTPException(status_code=503, detail=f"Server configuration missing: {name}")
    return value.strip()


def setting_any(*names: str) -> str:
    for name in names:
        value = os.getenv(name)
        if is_configured_value(value):
            return value.strip()
    raise HTTPException(status_code=503, detail=f"Server configuration missing: {names[0]}")


def is_configured_value(value: str | None) -> bool:
    if not value:
        return False
    normalized = value.strip().lower()
    return bool(normalized) and not any(
        marker in normalized
        for marker in ("your-", "placeholder", "redacted", "replace_me", "••", "***", "...")
    )


def supabase() -> Client:
    return create_client(
        setting("SUPABASE_URL"),
        setting_any("SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"),
    )


def openai_client() -> OpenAI:
    return OpenAI(api_key=setting("OPENAI_API_KEY"))


def openai_http_error(exc: OpenAIError) -> HTTPException:
    if isinstance(exc, RateLimitError):
        error_body = exc.body.get("error") if isinstance(exc.body, dict) else None
        if not isinstance(error_body, dict):
            error_body = {}
        if (
            getattr(exc, "code", None) == "insufficient_quota"
            or error_body.get("type") == "insufficient_quota"
            or error_body.get("code") == "credit_balance_exhausted"
        ):
            logger.warning("OpenAI API quota is exhausted")
            return HTTPException(
                status_code=503,
                detail="OpenAI API credits are exhausted. Add credits or configure billing to continue AI research and document processing.",
            )
        return HTTPException(
            status_code=429,
            detail="The OpenAI API rate limit was reached. Wait briefly and try again.",
        )
    if isinstance(exc, AuthenticationError):
        logger.error("OpenAI rejected the configured API key")
        return HTTPException(status_code=503, detail="The configured OpenAI API key was rejected.")
    if isinstance(exc, APIConnectionError):
        logger.error("Could not connect to the OpenAI API")
        return HTTPException(status_code=502, detail="Could not connect to the OpenAI API. Try again shortly.")
    if isinstance(exc, APIStatusError):
        logger.error("OpenAI API returned HTTP %s", exc.status_code)
        return HTTPException(
            status_code=502,
            detail=f"The OpenAI API request failed with status {exc.status_code}. Try again shortly.",
        )
    logger.error("OpenAI request failed (%s)", type(exc).__name__)
    return HTTPException(status_code=502, detail="The OpenAI API request failed. Try again shortly.")


def model_name() -> str:
    return os.getenv("OPENAI_CHAT_MODEL", "gpt-4o-mini")


def embedding_model() -> str:
    return os.getenv("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small")


def execute(query: Any) -> list[dict[str, Any]]:
    response = query.execute()
    return response.data or []


def auth_http_error(action: str, exc: AuthError) -> HTTPException:
    code = getattr(exc, "code", None)
    message = str(exc).strip()
    normalized = message.lower()
    logger.warning("Supabase Auth %s failed (code=%s)", action, code or "unknown")
    if code == "user_already_exists" or "already registered" in normalized:
        return HTTPException(status_code=409, detail="This email is already registered. Sign in instead.")
    if "email not confirmed" in normalized:
        return HTTPException(status_code=403, detail="Confirm your email before signing in.")
    if "email rate limit" in normalized:
        return HTTPException(status_code=429, detail="Email confirmation rate limit reached. Try again later.")
    if "database error saving new user" in normalized:
        return HTTPException(
            status_code=502,
            detail="Supabase could not save the new user. Check the profile trigger and database schema.",
        )
    status = getattr(exc, "status", 400)
    try:
        status = int(status)
    except (TypeError, ValueError):
        status = 400
    status = status if 400 <= status < 500 else 502
    return HTTPException(
        status_code=status,
        detail=message[:300] if message else f"Supabase Auth {action} failed.",
    )


def current_user(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="A bearer access token is required")
    token = authorization[7:].strip()
    client = supabase()
    try:
        auth_user = client.auth.get_user(token).user
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Invalid or expired access token") from exc
    if auth_user is None:
        raise HTTPException(status_code=401, detail="Invalid or expired access token")
    try:
        profile = execute(
            client.table("profiles").select("id,full_name,role").eq("id", auth_user.id).limit(1)
        )
    except APIError as exc:
        if getattr(exc, "code", None) == "PGRST205":
            raise HTTPException(
                status_code=503,
                detail="Supabase database schema is missing. Apply backend/schema.sql in the Supabase SQL editor.",
            ) from exc
        raise HTTPException(status_code=503, detail="Unable to load the user profile from Supabase") from exc
    if not profile:
        metadata = getattr(auth_user, "user_metadata", None) or {}
        try:
            execute(
                client.table("profiles").insert({
                    "id": auth_user.id,
                    "full_name": metadata.get("full_name", ""),
                })
            )
        except APIError as exc:
            if getattr(exc, "code", None) != "23505":
                raise HTTPException(status_code=503, detail="Unable to create the user profile in Supabase") from exc
        profile = execute(
            client.table("profiles").select("id,full_name,role").eq("id", auth_user.id).limit(1)
        )
    if not profile:
        raise HTTPException(status_code=403, detail="User profile is not configured")
    return {**profile[0], "email": auth_user.email}


def require_case_access(case_id: str, user: dict[str, Any], client: Client) -> dict[str, Any]:
    rows = execute(client.table("cases").select("*").eq("id", case_id).limit(1))
    if not rows:
        raise HTTPException(status_code=404, detail="Case not found")
    if user["role"] != "admin":
        membership = execute(
            client.table("case_members")
            .select("case_id")
            .eq("case_id", case_id)
            .eq("user_id", user["id"])
            .limit(1)
        )
        if not membership:
            raise HTTPException(status_code=403, detail="You do not have access to this case")
    return rows[0]


def split_pages(pages: list[tuple[int, str]], size: int = 1200, overlap: int = 150) -> list[dict[str, Any]]:
    chunks: list[dict[str, Any]] = []
    for page_number, text in pages:
        cleaned = re.sub(r"\s+", " ", text).strip()
        if not cleaned:
            continue
        start = 0
        while start < len(cleaned):
            end = min(start + size, len(cleaned))
            if end < len(cleaned):
                boundary = cleaned.rfind(" ", start, end)
                if boundary > start + size // 2:
                    end = boundary
            chunks.append({"page_number": page_number, "content": cleaned[start:end]})
            if end >= len(cleaned):
                break
            start = max(start + 1, end - overlap)
    return chunks


def extract_document(filename: str, content: bytes) -> list[tuple[int, str]]:
    suffix = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
    if suffix == "pdf":
        reader = PdfReader(io.BytesIO(content))
        if reader.is_encrypted:
            raise ValueError("Password-protected PDFs are not supported")
        return [(index, page.extract_text() or "") for index, page in enumerate(reader.pages, start=1)]
    if suffix == "docx":
        doc = WordDocument(io.BytesIO(content))
        text = "\n".join(paragraph.text for paragraph in doc.paragraphs if paragraph.text.strip())
        text += "\n" + "\n".join(
            " | ".join(cell.text for cell in row.cells)
            for table in doc.tables
            for row in table.rows
        )
        return [(1, text)]
    raise ValueError("Only PDF and DOCX documents are supported")


def extract_metadata(text: str) -> dict[str, Any]:
    text = re.sub(r"\b([A-Za-z]{2,})\1\b", r"\1", text, flags=re.IGNORECASE)
    text = re.sub(r"[ \t]+", " ", text).replace("\ufffd", "-").replace("–", "-").replace("—", "-")
    patterns = {
        "case_number": r"(?im)^\s*(?:(?:[A-Z0-9./()&-]+)\s+){0,5}(?:case|suit|appeal|petition|application)\s*(?:no\.?|number)\s*[:#-]?\s*([^\n,;]{2,100})",
        "court": r"(?im)^\s*(?:in the\s+)?((?:supreme|high|district|sessions|civil|criminal)[^\n]{0,100}court[^\n]*)",
        "date_mentions": r"\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|(?:\d{1,2}(?:st|nd|rd|th)?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})\b",
        "legal_references": r"\b(?:sections?|secs?\.?|articles?|arts?\.?|rules?|orders?)\s+\d+[A-Za-z]?(?:\([^)]+\))?(?:\s+of\s+[\w .()'-]{2,80})?|\b\d+\s+U\.?S\.?\s+\d+\b",
    }
    found: dict[str, Any] = {}
    for key, pattern in patterns.items():
        matches = re.findall(pattern, text, flags=re.IGNORECASE)
        if matches:
            normalized = list(dict.fromkeys(match.strip() for match in matches))
            if key == "case_number" and not re.search(r"\d", normalized[0]):
                continue
            found[key] = normalized[:30] if key in {"date_mentions", "legal_references"} else normalized[0]

    lines = [line.strip() for line in text.splitlines() if line.strip()]

    def party_for_role(role_pattern: str) -> str | None:
        for index, line in enumerate(lines[:80]):
            match = re.search(r"\.{2,}\s*" + role_pattern + r"\b", line, flags=re.IGNORECASE)
            if not match:
                continue
            party = line[:match.start()].strip(" .,:")
            if party.lower().startswith("through ") and index:
                party = lines[index - 1].strip(" ,")
            party = re.sub(r"\s+", " ", party).strip()
            if party:
                return party
        return None

    petitioners = party_for_role(r"petitioners?|appellants?|plaintiffs?|applicants?")
    respondents = party_for_role(r"respondents?|defendants?")
    if petitioners and respondents:
        found["parties"] = f"{petitioners} v. {respondents}"
    elif petitioners or respondents:
        found["parties"] = petitioners or respondents

    heading = next((line for line in lines[:12] if "landmark cases" in line.lower()), None)
    if heading:
        found["document_title"] = heading[:180]
        for key in ("case_number", "court", "parties"):
            found.pop(key, None)

    doc_type = re.search(
        r"\b(complaint|petition|motion|order|judgment|judgement|affidavit|notice|brief|memorandum|contract|agreement|deposition)\b",
        text[:12000],
        flags=re.IGNORECASE,
    )
    if doc_type and not found.get("document_title"):
        found["document_type"] = doc_type.group(1).capitalize()
    return found


def extract_preview_text(filename: str, content: bytes) -> str:
    if filename.lower().endswith(".pdf"):
        reader = PdfReader(io.BytesIO(content))
        if reader.is_encrypted:
            raise ValueError("Password-protected PDFs are not supported")
        return reader.pages[0].extract_text() or "" if reader.pages else ""
    raise ValueError("Case intake currently supports PDF files only")


def case_title_from_document(filename: str, metadata: dict[str, Any]) -> str:
    if metadata.get("parties"):
        return str(metadata["parties"])
    if metadata.get("document_title"):
        return str(metadata["document_title"])
    stem = filename.rsplit(".", 1)[0].replace("_", " ").replace("-", " ").strip()
    return f"Case from {stem or 'uploaded PDF'}"


def embed_texts(client: OpenAI, texts: list[str]) -> list[list[float]]:
    embeddings: list[list[float]] = []
    for start in range(0, len(texts), 64):
        result = client.embeddings.create(model=embedding_model(), input=texts[start : start + 64])
        embeddings.extend(item.embedding for item in result.data)
    return embeddings


class RegisterBody(BaseModel):
    email: str
    password: str = Field(min_length=8)
    full_name: str = Field(min_length=1, max_length=120)


class LoginBody(BaseModel):
    email: str
    password: str


class CaseBody(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    case_number: str | None = None
    court: str | None = None
    description: str = ""


class ChatBody(BaseModel):
    case_id: str
    question: str = Field(min_length=1, max_length=4000)
    history: list["ChatTurn"] = Field(default_factory=list, max_length=6)


class ChatTurn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=4000)


@app.get("/health")
def health() -> dict[str, Any]:
    supabase_configured = bool(
        is_configured_value(os.getenv("SUPABASE_URL"))
        and (
            is_configured_value(os.getenv("SUPABASE_PUBLISHABLE_KEY"))
            or is_configured_value(os.getenv("SUPABASE_ANON_KEY"))
        )
        and (
            is_configured_value(os.getenv("SUPABASE_SECRET_KEY"))
            or is_configured_value(os.getenv("SUPABASE_SERVICE_ROLE_KEY"))
        )
    )
    database_ready = False
    if supabase_configured:
        try:
            client = supabase()
            for table in (
                "profiles",
                "cases",
                "case_members",
                "documents",
                "document_chunks",
                "research_queries",
            ):
                client.table(table).select("*").limit(0).execute()
            database_ready = True
        except APIError as exc:
            logger.warning("Supabase schema readiness check failed (%s)", getattr(exc, "code", "unknown"))
        except httpx.HTTPError as exc:
            logger.warning("Supabase readiness request failed (%s)", type(exc).__name__)
    return {
        "status": "ok",
        "service": "casework-ai-api",
        "configured": {
            "supabase": supabase_configured,
            "database": database_ready,
            "openai": is_configured_value(os.getenv("OPENAI_API_KEY")),
        },
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.post("/auth/register", status_code=201)
def register(body: RegisterBody) -> dict[str, Any]:
    client = create_client(
        setting("SUPABASE_URL"),
        setting_any("SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY"),
    )
    try:
        result = client.auth.sign_up(
            {"email": body.email, "password": body.password, "options": {"data": {"full_name": body.full_name}}}
        )
    except AuthError as exc:
        raise auth_http_error("registration", exc) from exc
    except httpx.HTTPError as exc:
        logger.warning("Supabase Auth registration request failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Could not reach Supabase Auth. Check the project URL and try again.") from exc
    session = result.session
    return {
        "user": {"id": result.user.id, "email": result.user.email} if result.user else None,
        "access_token": session.access_token if session else None,
        "refresh_token": session.refresh_token if session else None,
        "message": None if session else "Check your email to confirm your account, then log in.",
    }


@app.post("/auth/login")
def login(body: LoginBody) -> dict[str, Any]:
    client = create_client(
        setting("SUPABASE_URL"),
        setting_any("SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY"),
    )
    try:
        result = client.auth.sign_in_with_password({"email": body.email, "password": body.password})
    except AuthError as exc:
        raise auth_http_error("login", exc) from exc
    except httpx.HTTPError as exc:
        logger.warning("Supabase Auth login request failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Could not reach Supabase Auth. Check the project URL and try again.") from exc
    if not result.session:
        raise HTTPException(status_code=401, detail="Login did not return an active session")
    user = current_user(f"Bearer {result.session.access_token}")
    return {
        "access_token": result.session.access_token,
        "refresh_token": result.session.refresh_token,
        "user": user,
    }


@app.get("/auth/me")
def get_me(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    return user


@app.get("/dashboard")
def dashboard(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    client = supabase()
    if user["role"] == "admin":
        cases = execute(client.table("cases").select("id,title,created_at").order("created_at", desc=True))
    else:
        memberships = execute(
            client.table("case_members").select("case_id").eq("user_id", user["id"])
        )
        case_ids = [item["case_id"] for item in memberships]
        cases = execute(
            client.table("cases").select("id,title,created_at").in_("id", case_ids).order("created_at", desc=True)
        ) if case_ids else []
    case_ids = [item["id"] for item in cases]
    documents = execute(
        client.table("documents").select("id,case_id,filename,status,created_at").in_("case_id", case_ids)
    ) if case_ids else []
    queries = execute(
        client.table("research_queries")
        .select("id,case_id,question,created_at")
        .eq("user_id", user["id"])
        .order("created_at", desc=True)
        .limit(5)
    )
    stats = []
    for case in cases:
        case_docs = [doc for doc in documents if doc["case_id"] == case["id"]]
        stats.append({**case, "document_count": len(case_docs), "pending_count": sum(doc["status"] == "processing" for doc in case_docs)})
    return {
        "total_cases": len(cases),
        "total_documents": len(documents),
        "documents_awaiting_processing": sum(doc["status"] == "processing" for doc in documents),
        "recent_cases": cases[:5],
        "recent_queries": queries,
        "case_statistics": stats,
    }


@app.post("/cases", status_code=201)
def create_case(body: CaseBody, user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    client = supabase()
    row = {
        **body.model_dump(),
        "created_by": user["id"],
    }
    result = execute(client.table("cases").insert(row).select("*"))
    case = result[0]
    execute(client.table("case_members").insert({"case_id": case["id"], "user_id": user["id"], "role": "owner"}))
    return case


@app.post("/cases/intake", status_code=201)
async def intake_case(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    title: str | None = Form(None),
    case_number: str | None = Form(None),
    court: str | None = Form(None),
    description: str | None = Form(None),
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    content = await file.read()
    if len(content) > 20 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Documents must be 20 MB or smaller")
    original_filename = file.filename or "document.pdf"
    filename = original_filename.replace("\\", "/").rsplit("/", 1)[-1]
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=415, detail="Case intake currently supports PDF files only")
    if not content:
        raise HTTPException(status_code=400, detail="The uploaded PDF is empty")
    try:
        preview_text = extract_preview_text(filename, content)
    except (ValueError, PdfReadError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    metadata = extract_metadata(preview_text)
    client = supabase()
    case_row = {
        "title": title.strip() if title and title.strip() else case_title_from_document(filename, metadata),
        "case_number": case_number.strip() if case_number and case_number.strip() else metadata.get("case_number"),
        "court": court.strip() if court and court.strip() else metadata.get("court"),
        "description": description.strip() if description and description.strip() else "",
        "created_by": user["id"],
    }
    created_cases = execute(client.table("cases").insert(case_row).select("*"))
    case = created_cases[0]
    execute(client.table("case_members").insert({"case_id": case["id"], "user_id": user["id"], "role": "owner"}))

    document_id = str(uuid.uuid4())
    storage_path = f"{case['id']}/{document_id}/{filename}"
    content_type = file.content_type or "application/pdf"
    document_row = {
        "id": document_id,
        "case_id": case["id"],
        "filename": filename,
        "content_type": content_type,
        "storage_path": storage_path,
        "status": "processing",
        "uploaded_by": user["id"],
    }
    documents = execute(client.table("documents").insert(document_row).select("*"))
    background_tasks.add_task(
        process_document, document_id, case["id"], filename, content_type, storage_path, content
    )
    return {"case": case, "document": documents[0], "extracted_metadata": metadata}


@app.get("/cases")
def list_cases(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]:
    client = supabase()
    if user["role"] == "admin":
        return execute(client.table("cases").select("*").order("created_at", desc=True))
    memberships = execute(client.table("case_members").select("case_id").eq("user_id", user["id"]))
    case_ids = [row["case_id"] for row in memberships]
    if not case_ids:
        return []
    return execute(client.table("cases").select("*").in_("id", case_ids).order("created_at", desc=True))


def process_document(
    document_id: str,
    case_id: str,
    filename: str,
    content_type: str,
    storage_path: str,
    content: bytes,
) -> None:
    client = supabase()
    try:
        client.storage.from_("case-documents").upload(
            storage_path, content, {"content-type": content_type, "upsert": "false"}
        )
        pages = extract_document(filename, content)
        full_text = "\n".join(text for _, text in pages)
        if not full_text.strip():
            raise ValueError("No searchable text was found. Scanned PDFs need OCR before upload.")
        chunks = split_pages(pages)
        if not chunks:
            raise ValueError("No searchable text was found in the document")
        ai = openai_client()
        embeddings = embed_texts(ai, [chunk["content"] for chunk in chunks])
        chunk_rows = [
            {
                "document_id": document_id,
                "case_id": case_id,
                "page_number": chunk["page_number"],
                "chunk_index": index,
                "content": chunk["content"],
                "embedding": embeddings[index],
            }
            for index, chunk in enumerate(chunks)
        ]
        for start in range(0, len(chunk_rows), 100):
            execute(client.table("document_chunks").insert(chunk_rows[start : start + 100]))
        metadata = extract_metadata(full_text)
        excerpt_parts: list[str] = []
        excerpt_length = 0
        for page_number, page_text in pages:
            page_excerpt = f"[{filename} p. {page_number}]\n{page_text.strip()}\n\n"
            excerpt_parts.append(page_excerpt[: max(0, 18000 - excerpt_length)])
            excerpt_length += len(excerpt_parts[-1])
            if excerpt_length >= 18000:
                break
        excerpt = "".join(excerpt_parts)
        summary_result = ai.chat.completions.create(
            model=model_name(),
            temperature=0.1,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "Create a structured summary using only the supplied legal document text. Use these headings: "
                        "Overview, Key facts, Important dates, Arguments and observations, Missing information. "
                        "Cite factual statements with the supplied filename and page references. Never invent missing facts. "
                        "This is assistance for professional review, not legal advice."
                    ),
                },
                {"role": "user", "content": excerpt},
            ],
        )
        summary = summary_result.choices[0].message.content or "The model did not return a summary."

        cases = execute(
            client.table("cases")
            .select("title,case_number,court,description")
            .eq("id", case_id)
            .limit(1)
        )
        if cases:
            case = cases[0]
            case_updates: dict[str, Any] = {}
            if not case.get("case_number") and metadata.get("case_number"):
                case_updates["case_number"] = metadata["case_number"]
            if not case.get("court") and metadata.get("court"):
                case_updates["court"] = metadata["court"]
            if case.get("title", "").startswith("Case from "):
                derived_title = case_title_from_document(filename, metadata)
                if not derived_title.startswith("Case from "):
                    case_updates["title"] = derived_title
            if not case.get("description"):
                note_parts = [f"Imported from {filename}."]
                for label, key in (
                    ("Parties", "parties"),
                    ("Document type", "document_type"),
                    ("Dates", "date_mentions"),
                    ("Legal references", "legal_references"),
                ):
                    value = metadata.get(key)
                    if value:
                        rendered = ", ".join(value[:8]) if isinstance(value, list) else str(value)
                        note_parts.append(f"{label}: {rendered}.")
                case_updates["description"] = " ".join(note_parts)
            if case_updates:
                execute(client.table("cases").update(case_updates).eq("id", case_id))

        updated = execute(
            client.table("documents")
            .update({
                "status": "processed",
                "summary": summary,
                "extracted_metadata": metadata,
            })
            .eq("id", document_id)
            .select("*")
        )
    except Exception as exc:
        logger.exception("Document processing failed for %s", document_id)
        execute(
            client.table("documents")
            .update({"status": "failed", "summary": str(exc)[:500]})
            .eq("id", document_id)
        )


@app.post("/documents/upload", status_code=201)
async def upload_document(
    background_tasks: BackgroundTasks,
    case_id: str = Form(...),
    file: UploadFile = File(...),
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    content = await file.read()
    if len(content) > 20 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Documents must be 20 MB or smaller")
    original_filename = file.filename or "document"
    filename = original_filename.replace("\\", "/").rsplit("/", 1)[-1]
    if not filename or filename in {".", ".."}:
        raise HTTPException(status_code=400, detail="A valid document filename is required")
    if not filename.lower().endswith((".pdf", ".docx")):
        raise HTTPException(status_code=415, detail="Only PDF and DOCX documents are supported")
    client = supabase()
    require_case_access(case_id, user, client)
    document_id = str(uuid.uuid4())
    storage_path = f"{case_id}/{document_id}/{filename}"
    content_type = file.content_type or "application/octet-stream"
    row = {
        "id": document_id,
        "case_id": case_id,
        "filename": filename,
        "content_type": content_type,
        "storage_path": storage_path,
        "status": "processing",
        "uploaded_by": user["id"],
    }
    inserted = execute(client.table("documents").insert(row).select("*"))
    background_tasks.add_task(
        process_document, document_id, case_id, filename, content_type, storage_path, content
    )
    return inserted[0]


@app.get("/documents")
def list_documents(case_id: str, user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]:
    client = supabase()
    require_case_access(case_id, user, client)
    return execute(
        client.table("documents")
        .select("id,case_id,filename,content_type,status,summary,extracted_metadata,created_at")
        .eq("case_id", case_id)
        .order("created_at", desc=True)
    )


@app.get("/documents/{document_id}/download")
def download_document(document_id: str, user: dict[str, Any] = Depends(current_user)) -> dict[str, str]:
    client = supabase()
    rows = execute(client.table("documents").select("*").eq("id", document_id).limit(1))
    if not rows:
        raise HTTPException(status_code=404, detail="Document not found")
    document = rows[0]
    require_case_access(document["case_id"], user, client)
    signed = client.storage.from_("case-documents").create_signed_url(document["storage_path"], 60)
    return {"url": signed["signedURL"]}


@app.delete("/documents/{document_id}", status_code=204)
def delete_document(document_id: str, user: dict[str, Any] = Depends(current_user)) -> None:
    client = supabase()
    rows = execute(client.table("documents").select("*").eq("id", document_id).limit(1))
    if not rows:
        raise HTTPException(status_code=404, detail="Document not found")
    document = rows[0]
    require_case_access(document["case_id"], user, client)
    client.storage.from_("case-documents").remove([document["storage_path"]])
    execute(client.table("documents").delete().eq("id", document_id))


@app.post("/chat")
def chat(body: ChatBody, user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    client = supabase()
    require_case_access(body.case_id, user, client)
    ai = openai_client()
    processed_documents = execute(
        client.table("documents")
        .select("id")
        .eq("case_id", body.case_id)
        .eq("status", "processed")
        .limit(1)
    )
    matches = []
    if processed_documents:
        prior_context = "\n".join(f"{turn.role}: {turn.content[:1200]}" for turn in body.history[-6:])
        retrieval_query = f"{prior_context}\nFollow-up question: {body.question}" if prior_context else body.question
        try:
            query_vector = embed_texts(ai, [retrieval_query])[0]
        except OpenAIError as exc:
            raise openai_http_error(exc) from exc
        matches = client.rpc(
            "match_case_chunks",
            {"query_embedding": query_vector, "match_case": body.case_id, "match_count": 8, "min_similarity": 0.25},
        ).execute().data or []
    sources = []
    for item in matches:
        reference = {"document_id": item["document_id"], "filename": item["filename"], "page_number": item["page_number"]}
        if reference not in sources:
            sources.append(reference)
    if not processed_documents:
        answer = "No processed documents are available for this case yet. Check each document's processing status before asking questions."
    elif not matches:
        answer = "I could not find this information in the processed documents for this case. Try another question or upload relevant documents."
    else:
        context = "\n\n".join(
            f"[{item['filename']} p. {item['page_number']}]\n{item['content']}" for item in matches
        )
        conversation = [{"role": turn.role, "content": turn.content[:1200]} for turn in body.history[-6:]]
        conversation.append({"role": "user", "content": f"Question: {body.question}\n\nDocument excerpts:\n{context}"})
        try:
            completion = ai.chat.completions.create(
                model=model_name(),
                temperature=0.1,
                messages=[{
                    "role": "system",
                    "content": (
                        "Answer using only the supplied document excerpts. Cite every material claim using "
                        "[filename p. N]. If the excerpts do not contain the answer, say so plainly. "
                        "Conversation history may clarify a follow-up but is not evidence. Do not present "
                        "the response as legal advice; it is AI assistance for professional review."
                    ),
                }, *conversation],
            )
        except OpenAIError as exc:
            raise openai_http_error(exc) from exc
        answer = completion.choices[0].message.content or "The model did not return an answer."
    execute(
        client.table("research_queries").insert({
            "user_id": user["id"],
            "case_id": body.case_id,
            "question": body.question,
            "answer": answer,
            "sources": sources,
        })
    )
    return {"answer": answer, "sources": sources, "disclaimer": "AI-generated assistance for professional review, not verified legal advice."}


@app.post("/cases/{case_id}/summary")
def case_summary(case_id: str, user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    client = supabase()
    case = require_case_access(case_id, user, client)
    documents = execute(
        client.table("documents")
        .select("id,filename,summary,extracted_metadata,status")
        .eq("case_id", case_id)
        .eq("status", "processed")
    )
    chunk_rows = execute(
        client.table("document_chunks")
        .select("document_id,page_number,content")
        .eq("case_id", case_id)
        .order("document_id")
        .order("chunk_index")
        .limit(80)
    )
    if not documents or not chunk_rows:
        raise HTTPException(status_code=409, detail="Process at least one document before generating a case summary")
    text = "\n\n".join(
        f"[{next((doc['filename'] for doc in documents if doc['id'] == chunk['document_id']), 'Document')} p. {chunk['page_number']}]\n{chunk['content']}"
        for chunk in chunk_rows
    )
    completion = openai_client().chat.completions.create(
        model=model_name(),
        temperature=0.1,
        messages=[
            {
                "role": "system",
                "content": (
                    "Create a structured case summary using only the supplied materials. Return these headings: "
                    "Overview, Key facts, Important dates, Arguments and observations, Missing information. "
                    "Cite source filenames and page numbers for factual statements. Never invent missing facts."
                ),
            },
            {"role": "user", "content": f"Case: {case['title']} ({case.get('case_number') or 'number not recorded'})\n\n{ text }"},
        ],
    )
    summary = completion.choices[0].message.content or "The model did not return a summary."
    return {
        "case_id": case_id,
        "summary": summary,
        "sources": [{"document_id": doc["id"], "filename": doc["filename"]} for doc in documents],
        "disclaimer": "AI-generated assistance for professional review, not verified legal advice.",
    }
