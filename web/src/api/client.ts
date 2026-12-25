import type {
  AdminUserRow,
  AuditRow,
  AuthConfig,
  ChecklistItemDetail,
  ChecklistSummary,
  ClaimItem,
  ClaimProvenanceResponse,
  ContradictionRow,
  DocumentRow,
  GraphEdge,
  GraphNode,
  IncidentDetail,
  IncidentRow,
  InsightsSummary,
  JobStatus,
  PatternItem,
  SearchSimilarResponse,
  SystemStatus,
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

let accessToken: string | null = null;
let lastTraceId: string | null = null;

const MAX_PDF_CACHE_BYTES = 64 * 1024 * 1024;
const pdfBytesCache = new Map<string, ArrayBuffer>();
let pdfCacheBytes = 0;

export function clearPdfCache() {
  pdfBytesCache.clear();
  pdfCacheBytes = 0;
}

export function getLastTraceId(): string | null {
  return lastTraceId;
}

export function setToken(token: string | null) {
  accessToken = token;
  if (!token) {
    clearPdfCache();
  }
}

export function getToken(): string | null {
  return accessToken;
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const target = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(target)) {
      return decodeURIComponent(trimmed.slice(target.length));
    }
  }
  return null;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  const method = (init.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const csrf = readCookie('lossatlas_csrf');
    if (csrf && !headers.has('X-CSRF-Token')) {
      headers.set('X-CSRF-Token', csrf);
    }
  }
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`/api/v1${path}`, {
    ...init,
    credentials: 'include',
    headers,
  });

  if (!res.ok) {
    let payload: Record<string, unknown> = {};
    try {
      payload = await res.json();
    } catch {
      payload = {};
    }
    if (payload.traceId) lastTraceId = String(payload.traceId);
    if (res.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/auth/accept-invite')) {
      setToken(null);
      window.dispatchEvent(
        new CustomEvent('lossatlas:unauthorized', { detail: String(payload.detail || 'Session expired or revoked.') }),
      );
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

export async function downloadAuthorizedBlob(path: string, fallbackFilename: string): Promise<void> {
  const headers = new Headers();
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  const res = await fetch(`/api/v1${path}`, { credentials: 'include', headers });
  if (!res.ok) {
    throw new ApiProblemError(res.status, 'Export Failed', `Unable to export (${res.status}).`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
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
  const res = await fetch(`/api/v1/documents/${documentId}/versions/${versionId}/file`, {
    credentials: 'include',
    headers,
    signal,
  });
  if (!res.ok) {
    if (res.status === 401) {
      setToken(null);
      window.dispatchEvent(new CustomEvent('lossatlas:unauthorized', { detail: 'Session expired or revoked while loading PDF.' }));
    }
    throw new ApiProblemError(res.status, 'PDF Load Failed', `Unable to fetch PDF (${res.status}).`);
  }

  const buf = await res.arrayBuffer();
  if (buf.byteLength <= MAX_PDF_CACHE_BYTES) {
    while (pdfCacheBytes + buf.byteLength > MAX_PDF_CACHE_BYTES && pdfBytesCache.size > 0) {
      const oldestKey = pdfBytesCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldBuf = pdfBytesCache.get(oldestKey);
      pdfBytesCache.delete(oldestKey);
      if (oldBuf) pdfCacheBytes -= oldBuf.byteLength;
    }
    pdfBytesCache.set(cacheKey, buf);
    pdfCacheBytes += buf.byteLength;
  }
  return buf.slice(0);
}

export const api = {
  authConfig: (signal?: AbortSignal) => request<AuthConfig>('/auth/config', { signal }),
  login: (email: string, password: string) =>
    request<{ accessToken: string; expiresAt: string; user: UserProfile; mustChangePassword?: boolean }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<{ signedOut: boolean }>('/auth/logout', { method: 'POST' }),
  refreshSession: () =>
    request<{ accessToken: string; expiresAt: string; user: UserProfile; mustChangePassword?: boolean }>('/auth/refresh', {
      method: 'POST',
    }),
  logoutAll: () => request<{ revoked: boolean }>('/auth/logout-all', { method: 'POST' }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ changed: boolean; accessToken: string; expiresAt: string; user: UserProfile }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  acceptInvite: (token: string, displayName: string, password: string) =>
    request<{ accessToken: string; expiresAt: string; user: UserProfile }>('/auth/accept-invite', {
      method: 'POST',
      body: JSON.stringify({ token, displayName, password }),
    }),
  me: (signal?: AbortSignal) => request<UserProfile>('/auth/me', { signal }),

  getSystemStatus: (signal?: AbortSignal) => request<SystemStatus>('/system/status', { signal }),

  listDocuments: (params?: { q?: string; cursor?: string | null; limit?: number }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return request<{ items: DocumentRow[]; nextCursor?: string | null }>(`/documents${q ? `?${q}` : ''}`, { signal });
  },
  uploadDocument: (formData: FormData, idempotencyKey: string) =>
    request<{
      documentId: string;
      documentVersionId: string;
      jobId: string;
      status: string;
      sha256Hex: string;
      sanitizedActionsCount?: number;
    }>('/documents', {
      method: 'POST',
      body: formData,
      headers: { 'Idempotency-Key': idempotencyKey },
    }),
  updateDocumentMetadata: (
    id: string,
    payload: {
      title?: string;
      sourceAgency?: string;
      externalRefId?: string;
      licenseTag?: string;
      incidentDate?: string;
      industryNaics?: string;
      facilityType?: string;
    },
  ) =>
    request<{ id: string; title: string; sourceAgency: string }>(`/documents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  getJob: (jobId: string, signal?: AbortSignal) => request<JobStatus>(`/jobs/${jobId}`, { signal }),
  retryJob: (jobId: string) => request<{ jobId: string; status: string }>(`/jobs/${jobId}/retry`, { method: 'POST' }),
  reprocessVersion: (documentId: string, versionId: string) =>
    request<{ jobId: string; status: string }>(`/documents/${documentId}/versions/${versionId}/reprocess`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
    }),
  deleteDocument: (documentId: string) => request<void>(`/documents/${documentId}`, { method: 'DELETE' }),

  listIncidents: (params = '', signal?: AbortSignal) =>
    request<{ items: IncidentRow[]; nextCursor?: string | null }>(`/incidents${params}`, { signal }),
  getIncident: (id: string, includeAbstained = false, signal?: AbortSignal) =>
    request<{
      incident: IncidentDetail;
      latestExtractionRun?: Record<string, unknown> | null;
      claims: ClaimItem[];
    }>(`/incidents/${id}?includeAbstained=${includeAbstained}`, { signal }),
  getIncidentGraph: (id: string, includeProposed = true, signal?: AbortSignal) =>
    request<{ incidentId: string; epistemicNotice: string; nodes: GraphNode[]; edges: GraphEdge[] }>(
      `/incidents/${id}/graph?includeProposed=${includeProposed}`,
      { signal },
    ),
  getClaimProvenance: (claimId: string, signal?: AbortSignal) =>
    request<ClaimProvenanceResponse>(`/claims/${claimId}/provenance`, { signal }),

  searchSimilar: (
    body: {
      queryIncidentId?: string;
      queryText?: string;
      mode: string;
      includeUnverifiedEdges: boolean;
      filters?: {
        agencies?: string[];
        industryNaics?: string;
        excludeSameNaics?: boolean;
        dateFrom?: string;
        dateTo?: string;
      };
      topK: number;
    },
    signal?: AbortSignal,
  ) =>
    request<SearchSimilarResponse>('/search/similar', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    }),

  getInsights: (signal?: AbortSignal) =>
    request<{
      epistemicNotice: string;
      summary: InsightsSummary;
      patterns: PatternItem[];
    }>('/insights/patterns', { signal }),

  listContradictions: (status?: string, signal?: AbortSignal) =>
    request<{ items: ContradictionRow[] }>(`/contradictions${status ? `?status=${encodeURIComponent(status)}` : ''}`, { signal }),
  resolveContradiction: (id: string, rowVersion: number, resolutionStatus: string, resolutionNote: string) =>
    request<{ id: string; resolutionStatus: string; rowVersion: number }>(`/contradictions/${id}/resolve`, {
      method: 'POST',
      headers: { 'If-Match': `"${rowVersion}"`, 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ resolutionStatus, resolutionNote }),
    }),

  getReviewQueue: (status = 'ALL_OPEN', signal?: AbortSignal) =>
    request<{ items: ClaimItem[] }>(`/reviews/queue?status=${encodeURIComponent(status)}`, { signal }),
  decideClaim: (
    claimId: string,
    rowVersion: number,
    payload: { decision: string; rationale: string; editedSubjectLabel?: string; editedPredicate?: string; editedObjectLabel?: string },
  ) =>
    request<{ id: string; verificationStatus: string; rowVersion: number; autoClosedContradictions?: number }>(`/claims/${claimId}/decision`, {
      method: 'POST',
      headers: { 'If-Match': `"${rowVersion}"`, 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(payload),
    }),
  batchDecideClaims: (payload: {
    items: Array<{ claimId: string; expectedRowVersion: number }>;
    decision: string;
    rationale: string;
  }) =>
    request<{
      succeededCount: number;
      failedCount: number;
      results: Array<{ claimId: string; status: number; newStatus?: string; newRowVersion?: number; error?: string }>;
    }>('/claims/batch-decision', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(payload),
    }),

  getAuditMeta: (signal?: AbortSignal) => request<{ actions: string[]; entityTypes: string[] }>('/audit/meta', { signal }),
  listAudit: (params?: { action?: string; entityType?: string; beforeId?: number; limit?: number }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.action) qs.set('action', params.action);
    if (params?.entityType) qs.set('entityType', params.entityType);
    if (params?.beforeId) qs.set('beforeId', String(params.beforeId));
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return request<{ items: AuditRow[]; nextCursor?: number | null }>(`/audit${q ? `?${q}` : ''}`, { signal });
  },

  listChecklists: (params?: { cursor?: string | null; limit?: number }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return request<{ items: ChecklistSummary[]; nextCursor?: string | null }>(`/checklists${q ? `?${q}` : ''}`, { signal });
  },
  getChecklist: (id: string, signal?: AbortSignal) =>
    request<{ checklist: ChecklistSummary; items: ChecklistItemDetail[] }>(`/checklists/${id}`, { signal }),
  createChecklist: (payload: { title: string; targetContext?: string; items: Array<{ sourceClaimId: string; itemText: string }> }) =>
    request<{ id: string; status: string }>('/checklists', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(payload),
    }),
  updateChecklist: (id: string, payload: { title: string; targetContext?: string; items: Array<{ sourceClaimId: string; itemText: string }> }) =>
    request<{ id: string; status: string; itemCount: number }>(`/checklists/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteChecklist: (id: string) => request<void>(`/checklists/${id}`, { method: 'DELETE' }),
  approveChecklist: (id: string, rationale: string, allowUnverified = false) =>
    request<{ id: string; status: string; unverifiedItems: number }>(`/checklists/${id}/approve`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ rationale, allowUnverified }),
    }),

  listAdminUsers: (params?: { q?: string; cursor?: string | null; limit?: number }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return request<{ items: AdminUserRow[]; nextCursor?: string | null }>(`/admin/users${q ? `?${q}` : ''}`, { signal });
  },
  createAdminUser: (payload: {
    email: string;
    displayName: string;
    password?: string;
    role: string;
    externalSub?: string;
    mustChangePassword?: boolean;
  }) =>
    request<{ id: string; email: string; role: string; isActive: boolean }>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  createUserInvite: (payload: { email: string; displayName: string; role: string }) =>
    request<{ inviteId: string; role: string; expiresAt: string; token: string; invitePath: string }>('/admin/users/invite', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  resetUserPassword: (id: string, temporaryPassword?: string) =>
    request<{ id: string; temporaryPassword: string; mustChangePassword: boolean }>(`/admin/users/${id}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ temporaryPassword }),
    }),
  updateAdminUser: (id: string, payload: { role?: string; isActive?: boolean; externalSub?: string; unlockAccount?: boolean }) =>
    request<{ id: string; role: string; isActive: boolean; externalSub?: string | null }>(`/admin/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  reembedMismatched: () =>
    request<{ targetModel: string; queuedCount: number }>('/admin/maintenance/reembed-mismatched', {
      method: 'POST',
    }),
};
