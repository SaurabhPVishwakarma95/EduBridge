"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiHealth, AppUser, Case, CaseIntakeResult, Doc } from "@/lib/api";

type Dashboard = {
  total_cases: number;
  total_documents: number;
  documents_awaiting_processing: number;
  recent_cases: Case[];
  recent_queries: { id: string; question: string; created_at: string }[];
  case_statistics: Case[];
};
type Source = { document_id: string; filename: string; page_number?: number };
type ChatMessage = { question: string; answer: string; sources: Source[]; disclaimer: string };
type ChatResponse = Omit<ChatMessage, "question">;
type SummaryResult = { summary: string; sources: { document_id: string; filename: string }[] };
type Tab = "overview" | "cases" | "upload" | "research";

function initials(name?: string) {
  return (name || "Legal Team").split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
}

export default function Home() {
  const [token, setToken] = useState("");
  const [user, setUser] = useState<AppUser | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [cases, setCases] = useState<Case[]>([]);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [selectedCase, setSelectedCase] = useState("");
  const [documents, setDocuments] = useState<Doc[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [health, setHealth] = useState<ApiHealth | null>(null);
  const [healthError, setHealthError] = useState("");
  const selected = useMemo(() => cases.find((item) => item.id === selectedCase), [cases, selectedCase]);

  const refresh = useCallback(async (auth: string) => {
    const [caseRows, dash] = await Promise.all([
      api<Case[]>("/cases", auth),
      api<Dashboard>("/dashboard", auth),
    ]);
    setCases(caseRows);
    setDashboard(dash);
    setSelectedCase((current) => current && caseRows.some((item) => item.id === current) ? current : caseRows[0]?.id || "");
  }, []);

  const loadCase = useCallback(async (auth: string, caseId: string) => {
    if (!caseId) {
      setDocuments([]);
      return;
    }
    const rows = await api<Doc[]>(`/documents?case_id=${encodeURIComponent(caseId)}`, auth);
    setDocuments(rows);
  }, []);

  useEffect(() => {
    api<ApiHealth>("/health")
      .then(setHealth)
      .catch((err: Error) => setHealthError(err.message));
  }, []);

  useEffect(() => {
    const saved = window.sessionStorage.getItem("casework-token");
    if (!saved) return;
    setToken(saved);
    api<AppUser>("/auth/me", saved)
      .then(async (profile) => {
        setUser(profile);
        await refresh(saved);
      })
      .catch(() => {
        window.sessionStorage.removeItem("casework-token");
        setToken("");
      });
  }, [refresh]);

  useEffect(() => {
    if (!token || !selectedCase) return;
    loadCase(token, selectedCase).then(() => refresh(token)).catch((err: Error) => setError(err.message));
    setMessages([]);
    setSummary("");
  }, [token, selectedCase, loadCase, refresh]);

  useEffect(() => {
    if (!token || !selectedCase || !documents.some((document) => document.status === "processing")) return;
    const timer = window.setInterval(() => {
      Promise.all([loadCase(token, selectedCase), refresh(token)]).catch((err: Error) => setError(err.message));
    }, 4000);
    return () => window.clearInterval(timer);
  }, [documents, token, selectedCase, loadCase, refresh]);

  async function doLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ access_token: string; user: AppUser }>("/auth/login", undefined, {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), password: form.get("password") }),
      });
      window.sessionStorage.setItem("casework-token", result.access_token);
      setToken(result.access_token);
      setUser(result.user);
      await refresh(result.access_token);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function doRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ access_token: string | null; message: string | null; user: AppUser | null }>("/auth/register", undefined, {
        method: "POST",
        body: JSON.stringify({
          email: form.get("email"),
          password: form.get("password"),
          full_name: form.get("full_name"),
        }),
      });
      if (!result.access_token) {
        setNotice(result.message || "Account created. Confirm your email, then sign in.");
        return;
      }
      const profile = await api<AppUser>("/auth/me", result.access_token);
      window.sessionStorage.setItem("casework-token", result.access_token);
      setToken(result.access_token);
      setUser(profile);
      await refresh(result.access_token);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function signOut() {
    window.sessionStorage.removeItem("casework-token");
    setToken("");
    setUser(null);
    setCases([]);
    setDashboard(null);
  }

  async function createCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    if (!token) return;
    setBusy(true);
    setError("");
    const form = new FormData(formElement);
    try {
      const created = await api<Case>("/cases", token, {
        method: "POST",
        body: JSON.stringify({
          title: form.get("title"),
          case_number: form.get("case_number") || null,
          court: form.get("court") || null,
          description: form.get("description"),
        }),
      });
      await refresh(token);
      setSelectedCase(created.id);
      setNotice("Case created. You are its owner.");
      formElement.reset();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function uploadFiles(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    if (!token || !selectedCase) return;
    const input = formElement.elements.namedItem("files") as HTMLInputElement;
    const files = Array.from(input.files || []);
    if (!files.length) return;
    setBusy(true);
    setError("");
    try {
      for (const file of files) {
        const body = new FormData();
        body.append("case_id", selectedCase);
        body.append("file", file);
        await api<Doc>("/documents/upload", token, { method: "POST", body });
      }
      formElement.reset();
      setNotice(`${files.length} document${files.length === 1 ? "" : "s"} uploaded; processing has started.`);
      await Promise.all([loadCase(token, selectedCase), refresh(token)]);
    } catch (err) {
      setError((err as Error).message);
      await loadCase(token, selectedCase);
    } finally {
      setBusy(false);
    }
  }

  async function intakePdf(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    if (!token) return;
    const values = new FormData(formElement);
    const file = values.get("file");
    if (!(file instanceof File) || !file.size) {
      setError("Choose a PDF to create a case.");
      return;
    }
    const body = new FormData();
    body.append("file", file);
    for (const field of ["title", "case_number", "court", "description"]) {
      const value = String(values.get(field) || "").trim();
      if (value) body.append(field, value);
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<CaseIntakeResult>("/cases/intake", token, { method: "POST", body });
      formElement.reset();
      await refresh(token);
      setSelectedCase(result.case.id);
      await loadCase(token, result.case.id);
      setTab("cases");
      setNotice("Case created from PDF. Metadata extraction and AI summary generation have started.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteDocument(document: Doc) {
    if (!token || !window.confirm(`Delete "${document.filename}" and its indexed content?`)) return;
    setBusy(true);
    try {
      await api<void>(`/documents/${document.id}`, token, { method: "DELETE" });
      await Promise.all([loadCase(token, selectedCase), refresh(token)]);
      setNotice("Document deleted.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function downloadDocument(document: Doc) {
    if (!token) return;
    try {
      const result = await api<{ url: string }>(`/documents/${document.id}/download`, token);
      window.open(result.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function askQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !selectedCase) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const question = String(data.get("question") || "").trim();
    if (!question) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<ChatResponse>("/chat", token, {
        method: "POST",
        body: JSON.stringify({
          case_id: selectedCase,
          question,
          history: messages.flatMap((message) => [
            { role: "user", content: message.question },
            { role: "assistant", content: message.answer },
          ]).slice(-6),
        }),
      });
      setMessages((current) => [...current, { question, ...result }]);
      form.reset();
      await refresh(token);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function generateSummary() {
    if (!token || !selectedCase) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<SummaryResult>("/cases/" + selectedCase + "/summary", token, { method: "POST" });
      setSummary(result.summary);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!user) {
    return <AuthScreen onLogin={doLogin} onRegister={doRegister} busy={busy} error={error} notice={notice} health={health} healthError={healthError} />;
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#" onClick={() => setTab("overview")}><span className="brand-mark">B</span><span>briefcase<span className="brand-dot">.</span><small>LEGAL INTELLIGENCE</small></span></a>
        <div className="workspace-label">WORKSPACE</div>
        <nav className="nav-list" aria-label="Main navigation">
          <button className={tab === "overview" ? "nav-item active" : "nav-item"} onClick={() => setTab("overview")}><span>◫</span> Overview</button>
          <button className={tab === "cases" ? "nav-item active" : "nav-item"} onClick={() => setTab("cases")}><span>▤</span> Cases <b>{cases.length}</b></button>
          <button className={tab === "upload" ? "nav-item active" : "nav-item"} onClick={() => setTab("upload")}><span>↑</span> Upload PDF</button>
          <button className={tab === "research" ? "nav-item active" : "nav-item"} onClick={() => setTab("research")}><span>✳</span> AI Research</button>
        </nav>
        <div className="sidebar-bottom">
          <div className="secure-note"><span className="secure-icon">◈</span><div><strong>Private by design</strong><small>Case access is permission-based</small></div></div>
          <button className="profile-button" onClick={signOut}><span className="avatar">{initials(user.full_name || user.email)}</span><span className="profile-info"><strong>{user.full_name || user.email}</strong><small>{user.role.replace("_", " ")}</small></span><span className="sign-out">↗</span></button>
        </div>
      </aside>

      <section className="main-panel">
        <header className="topbar"><div className="breadcrumb">Workspace <span>/</span> <strong>{tab === "overview" ? "Overview" : tab === "cases" ? "Case management" : tab === "upload" ? "Upload PDF" : "AI Research"}</strong></div><div className="topbar-right"><span className={`status-dot ${healthError || !health?.configured.supabase || !health.configured.database ? "offline" : !health.configured.openai ? "warning" : ""}`} /> {healthError ? "API unavailable" : !health ? "Checking API…" : !health.configured.supabase ? "Supabase not configured" : !health.configured.database ? "Database schema missing" : !health.configured.openai ? "AI not configured" : "All systems operational"} <span className="topbar-divider" /><span className="avatar small">{initials(user.full_name || user.email)}</span></div></header>
        <div className="page-content">
          {(error || notice) && <div className={error ? "alert error-alert" : "alert success-alert"} role="status">{error || notice}<button onClick={() => { setError(""); setNotice(""); }} aria-label="Dismiss">×</button></div>}
          {tab === "overview" && <Overview dashboard={dashboard} cases={cases} onOpen={(id) => { setSelectedCase(id); setTab("cases"); }} />}
          {tab === "cases" && <CaseWorkspace cases={cases} selectedCase={selectedCase} setSelectedCase={setSelectedCase} selected={selected} documents={documents} busy={busy} onCreate={createCase} onUpload={uploadFiles} onDelete={deleteDocument} onDownload={downloadDocument} onSummary={generateSummary} summary={summary} setSummary={setSummary} />}
          {tab === "upload" && <CaseIntake onSubmit={intakePdf} busy={busy} />}
          {tab === "research" && <Research cases={cases} selectedCase={selectedCase} setSelectedCase={setSelectedCase} messages={messages} busy={busy} onAsk={askQuestion} documents={documents} />}
        </div>
      </section>
    </main>
  );
}

function AuthScreen({ onLogin, onRegister, busy, error, notice, health, healthError }: {
  onLogin: (event: FormEvent<HTMLFormElement>) => void;
  onRegister: (event: FormEvent<HTMLFormElement>) => void;
  busy: boolean;
  error: string;
  notice: string;
  health: ApiHealth | null;
  healthError: string;
}) {
  const [registering, setRegistering] = useState(false);
  return <main className="auth-page">
    <div className="auth-decoration"><div className="auth-orbit orbit-one" /><div className="auth-orbit orbit-two" /><div className="auth-quote"><span className="quote-mark">“</span><h2>Clarity in every<br />case. Confidence in<br />every decision.</h2><p>Your research, documents, and matter workflow — thoughtfully brought together.</p><div className="auth-rule" /><small>AI-ASSISTED. PROFESSIONAL-LED.</small></div></div>
    <section className="auth-form-wrap">
      <a className="brand auth-brand" href="#"><span className="brand-mark">B</span><span>briefcase<span className="brand-dot">.</span><small>LEGAL INTELLIGENCE</small></span></a>
      <div className="auth-form-card"><span className="eyebrow">{registering ? "GET STARTED" : "WELCOME BACK"}</span><h1>{registering ? "Create your account" : "Sign in to your workspace"}</h1><p className="muted">{registering ? "A secure space for your legal work." : "Your cases are right where you left them."}</p>
        <form onSubmit={registering ? onRegister : onLogin} className="auth-form">
          {registering && <label>Full name<input name="full_name" autoComplete="name" required placeholder="e.g. Alex Morgan" /></label>}
          <label>Work email<input name="email" type="email" autoComplete="email" required placeholder="you@firm.com" /></label>
          <label>Password<input name="password" type="password" autoComplete={registering ? "new-password" : "current-password"} minLength={8} required placeholder="At least 8 characters" /></label>
          <button className="primary-button full-button" disabled={busy || !health?.configured.supabase || !health.configured.database}>{busy ? "Please wait..." : registering ? "Create account" : "Sign in"} <span>→</span></button>
        </form>
        {healthError && <div className="inline-error">{healthError}</div>}
        {health && !health.configured.supabase && <div className="inline-error">The API is running, but Supabase is not configured. Set SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SECRET_KEY in the backend environment.</div>}
        {health?.configured.supabase && !health.configured.database && <div className="inline-error">Supabase is connected, but the application tables are missing. Run <strong>backend/schema.sql</strong> in your Supabase SQL editor, then refresh this page.</div>}
        {health?.configured.supabase && health.configured.database && !health.configured.openai && <div className="inline-notice">Sign-in is available. Set OPENAI_API_KEY to enable document processing and AI research.</div>}
        {error && <div className="inline-error">{error}</div>}{notice && <div className="inline-notice">{notice}</div>}
        <p className="auth-switch">{registering ? "Already have an account?" : "New to Briefcase?"} <button onClick={() => setRegistering(!registering)}>{registering ? "Sign in" : "Create an account"}</button></p>
        <div className="auth-legal">By continuing, you agree to keep client information confidential.<br />AI outputs are for professional review only.</div>
      </div>
      <div className="auth-footer"><span>© 2026 Briefcase</span><span>Secure workspace <i className="mini-lock">◇</i></span></div>
    </section>
  </main>;
}

function Overview({ dashboard, cases, onOpen }: { dashboard: Dashboard | null; cases: Case[]; onOpen: (id: string) => void }) {
  const stats = [
    { label: "Active cases", value: dashboard?.total_cases ?? cases.length, icon: "▤", trend: "Across your workspace", tone: "blue" },
    { label: "Documents", value: dashboard?.total_documents ?? 0, icon: "▧", trend: "In your case files", tone: "violet" },
    { label: "Processing", value: dashboard?.documents_awaiting_processing ?? 0, icon: "◷", trend: "Documents in progress", tone: "amber" },
  ];
  return <><div className="page-heading"><div><span className="eyebrow">YOUR WORKSPACE</span><h1>Good work starts with clarity.</h1><p>Here’s what’s happening across your matters today.</p></div><span className="date-chip">{new Date().toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</span></div>
    <div className="stat-grid">{stats.map((item) => <div className="stat-card" key={item.label}><div className={`stat-icon ${item.tone}`}>{item.icon}</div><span className="stat-label">{item.label}</span><strong>{item.value}</strong><small>{item.trend}</small></div>)}</div>
    <div className="section-grid">
      <section className="content-card case-list-card"><div className="card-heading"><div><span className="eyebrow">MATTERS</span><h2>Recently accessed cases</h2></div><button className="text-button" onClick={() => onOpen(cases[0]?.id || "")}>View all <span>→</span></button></div>
        {(dashboard?.recent_cases || cases.slice(0, 5)).length ? <div className="compact-case-list">{(dashboard?.recent_cases || cases.slice(0, 5)).map((item) => <button className="compact-case" key={item.id} onClick={() => onOpen(item.id)}><span className="case-symbol">§</span><span className="compact-case-info"><strong>{item.title}</strong><small>{item.case_number || "Case number not added"}</small></span><span className="compact-date">{new Date(item.created_at).toLocaleDateString()}</span><span className="row-arrow">↗</span></button>)}</div> : <EmptyState title="No cases yet" text="Create a matter to start organizing your case files." />}
      </section>
      <section className="content-card activity-card"><div className="card-heading"><div><span className="eyebrow">RESEARCH</span><h2>Recent AI queries</h2></div><span className="sparkle">✳</span></div>
        {dashboard?.recent_queries.length ? <div className="query-list">{dashboard.recent_queries.map((query) => <div className="query-row" key={query.id}><span className="query-bullet">✳</span><div><strong>{query.question}</strong><small>{new Date(query.created_at).toLocaleString()}</small></div></div>)}</div> : <EmptyState title="Your research starts here" text="Ask questions across the documents in any authorized case." />}
        <div className="assist-note"><span>✳</span><p><strong>Grounded in your documents</strong><br />Answers include source references for review.</p></div>
      </section>
    </div>
    <section className="content-card case-stats-card"><div className="card-heading"><div><span className="eyebrow">CASE OVERVIEW</span><h2>Document activity by case</h2></div><span className="subtle-count">{dashboard?.case_statistics.length || 0} matters</span></div>
      {dashboard?.case_statistics.length ? <div className="stats-table"><div className="stats-table-head"><span>CASE</span><span>DOCUMENTS</span><span>PROCESSING</span></div>{dashboard.case_statistics.slice(0, 6).map((item) => <button className="stats-table-row" key={item.id} onClick={() => onOpen(item.id)}><strong>{item.title}</strong><span>{item.document_count}</span><span>{item.pending_count ? <em className="processing-pill">{item.pending_count} pending</em> : <em className="done-pill">Up to date</em>}</span></button>)}</div> : <EmptyState title="No case activity yet" text="Once you add cases and documents, their activity will appear here." />}
    </section>
    <div className="disclaimer-strip"><span>ⓘ</span> AI-generated content is an aid for professional review, not verified legal advice.</div>
  </>;
}

function CaseWorkspace({ cases, selectedCase, setSelectedCase, selected, documents, busy, onCreate, onUpload, onDelete, onDownload, onSummary, summary, setSummary }: {
  cases: Case[]; selectedCase: string; setSelectedCase: (id: string) => void; selected?: Case;
  documents: Doc[]; busy: boolean; onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onUpload: (event: FormEvent<HTMLFormElement>) => void; onDelete: (document: Doc) => void;
  onDownload: (document: Doc) => void; onSummary: () => void; summary: string; setSummary: (value: string) => void;
}) {
  return <><div className="page-heading"><div><span className="eyebrow">CASE MANAGEMENT</span><h1>Your matters, in order.</h1><p>Manage case details and the documents that support your work.</p></div><span className="case-count-chip">{cases.length} {cases.length === 1 ? "case" : "cases"}</span></div>
    <div className="case-layout"><section className="content-card case-creation"><div className="card-heading"><div><span className="eyebrow">NEW MATTER</span><h2>Create a case</h2></div><span className="form-icon">＋</span></div>
      <form className="create-case-form" onSubmit={onCreate}><label>Case title<input name="title" required placeholder="e.g. Smith v. Northstar Holdings" /></label><div className="form-row"><label>Case number <span className="optional">Optional</span><input name="case_number" placeholder="e.g. 2025-CV-01842" /></label><label>Court <span className="optional">Optional</span><input name="court" placeholder="e.g. District Court" /></label></div><label>Notes <span className="optional">Optional</span><textarea name="description" rows={3} placeholder="Brief context for your team" /></label><button className="primary-button" disabled={busy}>Create case <span>→</span></button></form>
    </section>
    <section className="content-card case-detail-card"><div className="card-heading"><div><span className="eyebrow">CASE FILES</span><h2>{selected ? "Matter documents" : "Select a matter"}</h2></div></div>
      {cases.length ? <label className="select-case-label">CURRENT CASE<select value={selectedCase} onChange={(event) => setSelectedCase(event.target.value)}>{cases.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label> : <EmptyState title="No matters to show" text="Create your first case to add documents." />}
      {selected && <><div className="selected-case-meta"><div><strong>{selected.case_number || "Case number not added"}</strong><span>{selected.court || "Court not added"}</span></div><p>{selected.description || "No case notes yet."}</p></div>
        <form className="upload-box" onSubmit={onUpload}><label className="upload-drop"><span className="upload-symbol">↑</span><strong>Drop documents here or <u>browse files</u></strong><small>PDF or DOCX · 20 MB maximum per file</small><input type="file" name="files" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" multiple required /></label><button className="secondary-button" disabled={busy}>Upload &amp; process</button></form>
        <div className="document-header"><strong>Documents</strong><span>{documents.length} files</span></div>
        {documents.length ? <div className="document-list">{documents.map((doc) => <div className="document-row" key={doc.id}><span className="file-icon">{doc.filename.toLowerCase().endsWith(".pdf") ? "PDF" : "DOC"}</span><div className="document-info"><strong>{doc.filename}</strong><small>{new Date(doc.created_at).toLocaleDateString()} · <span className={`doc-status ${doc.status}`}>{doc.status}</span></small>{doc.summary && doc.status !== "processed" && <small className="doc-error">{doc.summary}</small>}{doc.status === "processed" && doc.summary && <DocumentSummary document={doc} />}</div><button className="icon-button" title="Download" onClick={() => onDownload(doc)}>↓</button><button className="icon-button danger" title="Delete" onClick={() => onDelete(doc)}>×</button></div>)}</div> : <p className="no-documents">Your case files will appear here after upload.</p>}
        <div className="summary-action"><button className="secondary-button" disabled={busy || documents.every((doc) => doc.status !== "processed")} onClick={onSummary}>✳ Generate AI case summary</button><span>For professional review</span></div>
        {summary && <div className="summary-result"><div className="summary-result-heading"><span>AI CASE SUMMARY</span><span>Review required</span></div><textarea value={summary} onChange={(event) => setSummary(event.target.value)} rows={11} aria-label="Editable case summary" /></div>}
      </>}
    </section></div>
    <div className="disclaimer-strip"><span>ⓘ</span> AI summaries are generated from processed files and must be reviewed by a legal professional.</div>
  </>;
}

function CaseIntake({ onSubmit, busy }: {
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  busy: boolean;
}) {
  return <>
    <div className="page-heading"><div><span className="eyebrow">PDF CASE INTAKE</span><h1>Start with a case document.</h1><p>Upload a PDF to create a matter, extract available details, and generate a reviewable summary.</p></div><span className="ai-chip"><span>✳</span> AI-ASSISTED</span></div>
    <div className="intake-layout">
      <section className="content-card intake-card">
        <div className="card-heading"><div><span className="eyebrow">NEW MATTER</span><h2>Upload a PDF</h2></div><span className="form-icon">↑</span></div>
        <form className="create-case-form" onSubmit={onSubmit}>
          <div className="intake-file-field"><span className="intake-file-label">PDF document</span>
            <label className="upload-drop intake-drop"><span className="upload-symbol">↑</span><strong>Choose a searchable PDF</strong><small>Up to 20 MB · scanned image-only PDFs need OCR first</small><input type="file" name="file" accept=".pdf,application/pdf" required /></label>
          </div>
          <label>Case title <span className="optional">Optional — extracted from the document when available</span><input name="title" placeholder="e.g. Smith v. Northstar Holdings" /></label>
          <div className="form-row"><label>Case number <span className="optional">Optional</span><input name="case_number" placeholder="Auto-detected if available" /></label><label>Court <span className="optional">Optional</span><input name="court" placeholder="Auto-detected if available" /></label></div>
          <label>Case notes <span className="optional">Optional</span><textarea name="description" rows={3} placeholder="Add context for your team" /></label>
          <button className="primary-button" disabled={busy}>Create case &amp; process PDF <span>→</span></button>
        </form>
      </section>
      <aside className="content-card intake-guide">
        <span className="eyebrow">WHAT HAPPENS NEXT</span>
        <h2>One upload, ready to review.</h2>
        <ol><li><strong>Case created</strong><span>Extracted title, number, court, and parties are used where available. Your entries take precedence.</span></li><li><strong>Document processed</strong><span>Text and page references are extracted and securely indexed for this case.</span></li><li><strong>Summary generated</strong><span>A structured AI summary and extracted details appear in the case workspace.</span></li></ol>
        <p className="intake-disclaimer">AI-generated content is assistance for professional review, not verified legal advice. Check extracted details and citations against the PDF.</p>
      </aside>
    </div>
  </>;
}

function DocumentSummary({ document }: { document: Doc }) {
  const metadata = document.extracted_metadata || {};
  const extracted = ([
    { label: "Parties", value: metadata.parties },
    { label: "Document type", value: metadata.document_type },
    { label: "Dates", value: metadata.date_mentions },
    { label: "Legal references", value: metadata.legal_references },
  ]).flatMap(({ label, value }) => {
    if (Array.isArray(value)) return value.length ? [`${label}: ${value.join(", ")}`] : [];
    return typeof value === "string" && value ? [`${label}: ${value}`] : [];
  });
  return <details className="document-summary" open><summary>AI-generated summary <span>Review required</span></summary><p>{document.summary}</p>{extracted.length > 0 && <small>{extracted.join(" · ")}</small>}</details>;
}

function Research({ cases, selectedCase, setSelectedCase, messages, busy, onAsk, documents }: {
  cases: Case[]; selectedCase: string; setSelectedCase: (id: string) => void;
  messages: ChatMessage[]; busy: boolean; onAsk: (event: FormEvent<HTMLFormElement>) => void; documents: Doc[];
}) {
  return <><div className="page-heading"><div><span className="eyebrow">DOCUMENT-GROUNDED RESEARCH</span><h1>Ask your case files.</h1><p>Explore the record with answers linked back to their sources.</p></div><span className="ai-chip"><span>✳</span> AI ASSISTANT</span></div>
    <div className="research-layout"><section className="content-card research-main"><div className="research-toolbar"><label>RESEARCHING IN<select value={selectedCase} onChange={(event) => setSelectedCase(event.target.value)} disabled={!cases.length}>{cases.length ? cases.map((item) => <option key={item.id} value={item.id}>{item.title}</option>) : <option value="">No authorized cases</option>}</select></label><span className="indexed-count"><i /> {documents.filter((doc) => doc.status === "processed").length} indexed documents</span></div>
      <div className="conversation">
        {!messages.length && <div className="research-empty"><div className="research-star">✳</div><h2>What would you like to understand?</h2><p>Ask a question about facts, dates, arguments, or references in this case.</p><div className="prompt-suggestions"><span>Try asking</span><button onClick={(event) => { const input = event.currentTarget.closest(".research-main")?.querySelector<HTMLInputElement>('input[name="question"]'); if (input) input.value = "What are the key dates mentioned in these documents?"; }}>“What are the key dates?”</button><button onClick={(event) => { const input = event.currentTarget.closest(".research-main")?.querySelector<HTMLInputElement>('input[name="question"]'); if (input) input.value = "Summarize the main arguments made by each party."; }}>“Summarize each party’s arguments”</button></div></div>}
        {messages.map((message, index) => <div className="message-pair" key={`${index}-${message.question}`}><div className="user-message"><span className="message-avatar">Y</span><p>{message.question}</p></div><div className="assistant-message"><span className="assistant-avatar">✳</span><div className="assistant-body"><span className="answer-label">BRIEFCASE AI</span><p className="answer-text">{message.answer}</p>{message.sources.length > 0 && <div className="sources"><strong>Sources</strong><div>{message.sources.map((source) => <span className="source-chip" key={`${source.document_id}-${source.page_number}`}>▧ {source.filename}{source.page_number ? ` · p. ${source.page_number}` : ""}</span>)}</div></div>}<div className="answer-disclaimer">ⓘ {message.disclaimer}</div></div></div></div>)}
        {busy && <div className="thinking"><span className="spinner" /> Reviewing the case record…</div>}
      </div>
      <form className="question-form" onSubmit={onAsk}><input name="question" placeholder={selectedCase ? "Ask a question about this case…" : "Create a case to begin researching"} disabled={!selectedCase || busy} required /><button className="send-button" disabled={!selectedCase || busy} aria-label="Send question">↑</button></form><p className="research-footnote">AI-generated research assistance can be incomplete. Verify all citations and conclusions against the source documents.</p>
    </section>
    <aside className="content-card research-side"><div className="card-heading"><div><span className="eyebrow">CASE MATERIALS</span><h2>In this case</h2></div></div><p className="side-intro">Answers are based only on indexed, processed documents in the selected case.</p>{documents.length ? <div className="side-doc-list">{documents.map((doc) => <div className="side-doc" key={doc.id}><span className="file-icon">{doc.filename.toLowerCase().endsWith(".pdf") ? "PDF" : "DOC"}</span><span><strong>{doc.filename}</strong><small className={`doc-status ${doc.status}`}>{doc.status}</small></span></div>)}</div> : <EmptyState title="No documents yet" text="Upload case files to make them available for research." />}<div className="privacy-card"><span>◈</span><div><strong>Your case stays private</strong><p>Only documents you have permission to access are included in search.</p></div></div></aside></div>
    <div className="disclaimer-strip"><span>ⓘ</span> AI-generated answers are not legal advice. Always review the original source before relying on an answer.</div>
  </>;
}

function EmptyState({ title, text }: { title: string; text: string }) {
  return <div className="empty-state"><span className="empty-icon">◇</span><strong>{title}</strong><p>{text}</p></div>;
}
