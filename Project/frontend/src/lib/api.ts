const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export async function api<T>(path: string, token?: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init?.body && !(init.body instanceof FormData)) headers.set("Content-Type", "application/json");
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, { ...init, headers });
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(`Cannot reach the API at ${API_URL}. Start the backend and check NEXT_PUBLIC_API_URL.`);
    }
    throw error;
  }
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const body = await response.json();
      detail = body.detail || detail;
    } catch {
      // Keep the HTTP status as the visible error when the API did not return JSON.
    }
    throw new Error(detail);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export type ApiHealth = {
  status: string;
  configured: { supabase: boolean; database: boolean; openai: boolean };
};
export type AppUser = { id: string; email: string; full_name: string; role: string };
export type Case = {
  id: string;
  title: string;
  case_number?: string | null;
  court?: string | null;
  description: string;
  created_at: string;
  document_count?: number;
  pending_count?: number;
};
export type Doc = {
  id: string;
  case_id: string;
  filename: string;
  status: string;
  summary: string;
  extracted_metadata: Record<string, unknown>;
  created_at: string;
};
export type CaseIntakeResult = {
  case: Case;
  document: Doc;
  extracted_metadata: Record<string, unknown>;
};
