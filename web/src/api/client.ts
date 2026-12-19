import type {
  AdminUserRow,
  AuditRow,
  ChecklistItemDetail,
  ChecklistSummary,
  ClaimItem,
  ContradictionRow,
  DocumentRow,
  GraphEdge,
  GraphNode,
  IncidentRow,
  SimilarIncidentResult,
  UserProfile,
} from '../types';

export class ApiProblemError extends Error {
  status: number;
  title: string;
  detail: string;
  traceId?: string;
  raw?: Record<string, unknown>;

  constructor(status: number, title: string, detail: string, traceId?: string, raw?: Record<string, unknown>) {
    super(detail || title);
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.traceId = traceId;
    this.raw = raw;
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

let accessToken: string | null = sessionStorage.getItem('lossatlas_jwt');
const MAX_PDF_CACHE_ENTRIES = 6;
const pdfBytesCache = new Map<string, ArrayBuffer>();

export function clearPdfCache() {
  pdfBytesCache.clear();
}

export function setToken(token: string | null) {
  accessToken = token;
  if (token) {
    sessionStorage.setItem('lossatlas_jwt', token);
  } else {
    sessionStorage.removeItem('lossatlas_jwt');
    pdfBytesCache.clear();
  }
}

export function getToken(): string | null {
  return accessToken;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`/api/v1${path}`, { ...init, headers });
  if (!res.ok) {
    let payload: Record<string, unknown> = {};
    try {
      payload = await res.json();
    } catch {
      payload = {};
    }
    if (res.status === 401 && !path.startsWith('/auth/login')) {
      setToken(null);
      window.dispatchEvent(new CustomEvent('lossatlas:unauthorized', { detail: String(payload.detail || 'Session expired or revoked.') }));
    }
    throw new ApiProblemError(
      res.status,
      String(payload.title || res.statusText),
      String(payload.detail || `Request failed (${res.status})`),
      payload.traceId ? String(payload.traceId) : undefined,
      payload,
    );
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function fetchAuthorizedPdfBytes(documentId: string, versionId: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const cacheKey = `${documentId}:${versionId}`;
  const cached = pdfBytesCache.get(cacheKey);
  if (cached) {
    pdfBytesCache.delete(cacheKey);
    pdfBytesCache.set(cacheKey, cached);
    return cached.slice(0);
  }

  const headers = new Headers();
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  const res = await fetch(`/api/v1/documents/${documentId}/versions/${versionId}/file`, { headers, signal });
  if (!res.ok) {
    if (res.status === 401) {
      setToken(null);
      window.dispatchEvent(new CustomEvent('lossatlas:unauthorized', { detail: 'Session expired or revoked while loading PDF.' }));
    }
    throw new ApiProblemError(res.status, 'PDF Load Failed', `Unable to fetch PDF (${res.status}).`);
  }
  const buf = await res.arrayBuffer();
  if (pdfBytesCache.size >= MAX_PDF_CACHE_ENTRIES) {
    const oldestKey = pdfBytesCache.keys().next().value;
    if (oldestKey !== undefined) pdfBytesCache.delete(oldestKey);
  }
  pdfBytesCache.set(cacheKey, buf);
  return buf.slice(0);
}

export const api = {
  login: (email: string, password: string) =>
    request<{ accessToken: string; expiresAt: string; user: UserProfile }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logoutAll: () => request<{ revoked: boolean }>('/auth/logout-all', { method: 'POST' }),
  me: (signal?: AbortSignal) => request<UserProfile>('/auth/me', { signal }),

  listDocuments: (signal?: AbortSignal) => request<{ items: DocumentRow[] }>('/documents', { signal }),
  uploadDocument: (formData: FormData, idempotencyKey: string) =>
    request<{
      documentId: string;
      documentVersionId: string;
      jobId: string;
      status: string;
      sha256Hex: string;
    }>('/documents', {
      method: 'POST',
      body: formData,
      headers: { 'Idempotency-Key': idempotencyKey },
    }),
  getJob: (jobId: string, signal?: AbortSignal) =>
    request<{ id: string; status: string; error_code?: string; error_detail?: string; attempt_count: number }>(`/jobs/${jobId}`, { signal }),
  retryJob: (jobId: string) => request<{ jobId: string; status: string }>(`/jobs/${jobId}/retry`, { method: 'POST' }),
  reprocessVersion: (documentId: string, versionId: string) =>
    request<{ jobId: string; status: string }>(`/documents/${documentId}/versions/${versionId}/reprocess`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
    }),
  deleteDocument: (documentId: string) =>
    request<void>(`/documents/${documentId}`, { method: 'DELETE' }),

  listIncidents: (params = '', signal?: AbortSignal) => request<{ items: IncidentRow[] }>(`/incidents${params}`, { signal }),
  getIncident: (id: string, includeAbstained = false, signal?: AbortSignal) =>
    request<{
      incident: IncidentRow & { document_title?: string; page_count?: number; version_no?: number; doc_stage?: string };
      latest_extraction_run?: Record<string, unknown> | null;
      claims: ClaimItem[];
    }>(`/incidents/${id}?includeAbstained=${includeAbstained}`, { signal }),
  getIncidentGraph: (id: string, includeProposed = true, signal?: AbortSignal) =>
    request<{ incident_id: string; epistemic_notice: string; nodes: GraphNode[]; edges: GraphEdge[] }>(
      `/incidents/${id}/graph?includeProposed=${includeProposed}`,
      { signal },
    ),

  searchSimilar: (
    body: {
      queryIncidentId?: string;
      queryText?: string;
      mode: string;
      includeUnverifiedEdges: boolean;
      filters?: { excludeSameNaics?: boolean };
      topK: number;
    },
    signal?: AbortSignal,
  ) =>
    request<{
      queryMode: string;
      epistemicNotice: string;
      latencyMs: number;
      embedderModel: string;
      results: SimilarIncidentResult[];
    }>('/search/similar', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    }),

  getInsights: (signal?: AbortSignal) =>
    request<{
      epistemic_notice: string;
      summary: {
        documents_count: number;
        incidents_count: number;
        verified_claims_count: number;
        needs_review_claims_count: number;
        proposed_high_claims_count: number;
        abstained_claims_count: number;
        open_contradictions_count: number;
        active_jobs_count: number;
      };
      patterns: Array<{
        canonical_name: string;
        entity_type: string;
        verified_incident_count: number;
        proposed_incident_count: number;
      }>;
    }>('/insights/patterns', { signal }),

  listContradictions: (status?: string, signal?: AbortSignal) =>
    request<{ items: ContradictionRow[] }>(`/contradictions${status ? `?status=${encodeURIComponent(status)}` : ''}`, { signal }),
  resolveContradiction: (id: string, rowVersion: number, resolutionStatus: string, resolutionNote: string) =>
    request(`/contradictions/${id}/resolve`, {
      method: 'POST',
      headers: { 'If-Match': `"${rowVersion}"` },
      body: JSON.stringify({ resolutionStatus, resolutionNote }),
    }),

  getReviewQueue: (status = 'ALL_OPEN', signal?: AbortSignal) =>
    request<{ items: ClaimItem[] }>(`/reviews/queue?status=${encodeURIComponent(status)}`, { signal }),
  decideClaim: (
    claimId: string,
    rowVersion: number,
    payload: { decision: string; rationale: string; editedSubjectLabel?: string; editedPredicate?: string; editedObjectLabel?: string },
  ) =>
    request<{ id: string; verification_status: string; row_version: number }>(`/claims/${claimId}/decision`, {
      method: 'POST',
      headers: { 'If-Match': `"${rowVersion}"` },
      body: JSON.stringify(payload),
    }),

  listAudit: (params?: { action?: string; entityType?: string; beforeId?: number; limit?: number }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.action) qs.set('action', params.action);
    if (params?.entityType) qs.set('entityType', params.entityType);
    if (params?.beforeId) qs.set('beforeId', String(params.beforeId));
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return request<{ items: AuditRow[]; next_cursor?: number | null }>(`/audit${q ? `?${q}` : ''}`, { signal });
  },

  listChecklists: (signal?: AbortSignal) => request<{ items: ChecklistSummary[] }>('/checklists', { signal }),
  getChecklist: (id: string, signal?: AbortSignal) =>
    request<{ checklist: ChecklistSummary; items: ChecklistItemDetail[] }>(`/checklists/${id}`, { signal }),
  createChecklist: (payload: { title: string; targetContext?: string; items: Array<{ sourceClaimId: string; itemText: string }> }) =>
    request<{ id: string; status: string }>('/checklists', { method: 'POST', body: JSON.stringify(payload) }),
  approveChecklist: (id: string, rationale: string, allowUnverified = false) =>
    request<{ id: string; status: string; unverified_items: number }>(`/checklists/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ rationale, allowUnverified }),
    }),

  listAdminUsers: (signal?: AbortSignal) => request<{ items: AdminUserRow[] }>('/admin/users', { signal }),
  createAdminUser: (payload: { email: string; displayName: string; password?: string; role: string; externalSub?: string }) =>
    request<{ id: string; email: string; role: string; is_active: boolean }>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAdminUser: (id: string, payload: { role?: string; isActive?: boolean; externalSub?: string; unlockAccount?: boolean }) =>
    request<{ id: string; role: string; is_active: boolean }>(`/admin/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
};
