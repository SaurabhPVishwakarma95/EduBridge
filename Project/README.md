# Briefcase — AI-assisted legal case management

A prototype with a Next.js frontend, FastAPI backend, and Supabase Auth, Postgres/pgvector, and private Storage. The supplied case PDFs are in `Cases/`; upload them from a case workspace after starting the application.

## What works when configured

- Email/password registration and login, profile roles (`admin`, `lawyer`, `research_associate`), and per-case membership checks.
- Case creation from a dedicated PDF intake screen, with extracted case title, number, court, and party details where available, plus authorized case listing.
- Private PDF/DOCX upload with background processing, text extraction, metadata extraction, source-page-cited structured summaries, page-aware chunking, OpenAI embeddings, status tracking, download links, and deletion.
- Case-scoped vector search and document-grounded chat with citations, conversational follow-ups, and an explicit not-found response.
- Structured AI case summaries, editable in the browser, plus dashboard statistics and recent research.
- AI output is labeled as assistance for professional review, not verified legal advice.

## Run locally

1. Create a Supabase project. In its SQL editor, run `backend/schema.sql`. The schema creates the private `case-documents` bucket and required tables, policies, and vector-search function.
2. Copy `backend/.env.example` to `backend/.env` and set your Supabase URL, publishable key, secret key, JWKS URL, and OpenAI key. Keep the Supabase secret and OpenAI keys on the backend only; do not commit `.env`. The Python backend uses the Supabase Python SDK, so the npm-only `@supabase/server` package does not apply here.
3. From `backend/`, install `requirements.txt` and run `uvicorn main:app --reload --port 8000`.
4. Copy `frontend/.env.example` to `frontend/.env.local`. From `frontend/`, run `npm install` and `npm run dev`.
5. Open `http://localhost:3000`, register, and confirm the email if Supabase email confirmation is enabled. Promote the first administrator in Supabase SQL:

   ```sql
   update public.profiles set role = 'admin' where id = 'AUTH_USER_UUID';
   ```

   New registrations default to `research_associate`. Lawyers/admins can be assigned by updating `profiles.role`.
6. Use **Upload PDF** to create a case directly from a searchable PDF, or create a case first and add PDFs/DOCX files in its workspace. The case intake screen extracts available details and shows the generated summary in the case workspace after processing. For example, upload `Cases/case_0.pdf` or `Cases/case_1.pdf`.

The sign-in screen checks Supabase connectivity and required application tables before enabling login. If it reports that the database schema is missing, apply `backend/schema.sql` in the Supabase SQL editor and refresh the page. Case intake is available at `POST /cases/intake`; it accepts a PDF and optional title, case number, court, and description fields.

The backend exposes `/docs` for the interactive REST API and `/health` for service/configuration status. Frontend users only see cases they own or are explicitly added to `case_members`; admins can see all cases. Case sharing/member administration is intentionally left to the trusted database operator in this prototype.

## Deployment

- In the repository root, configure the Vercel project root directory as `Project/frontend`. Set `NEXT_PUBLIC_API_URL` to the deployed Railway API URL.
- Configure the Railway service root directory as `Project/backend`. `railway.json` provides the start command and `/health` check. Set the variables from `backend/.env.example` in Railway, and set `FRONTEND_ORIGIN` to the deployed Vercel origin.
- Apply `backend/schema.sql` to the Supabase project. Do not expose the Supabase secret key to the browser.

PDFs must contain a searchable text layer; scanned image-only PDFs currently fail with a visible OCR-required processing error. PDF page citations are page-aware. DOCX extraction currently reports page 1 because DOCX does not provide stable rendered page boundaries.
