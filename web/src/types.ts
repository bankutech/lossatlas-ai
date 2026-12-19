export type Role = 'VIEWER' | 'ENGINEER' | 'REVIEWER' | 'ADMIN';

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  role: Role;
}

export interface Bbox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  page_width?: number;
  page_height?: number;
  unit?: string;
}

export interface Citation {
  document_id?: string;
  document_version_id: string;
  page_no: number;
  quote_verbatim: string;
  bbox?: Bbox | null;
  char_start?: number;
  char_end?: number;
}

export interface DocumentRow {
  id: string;
  source_agency: string;
  external_ref_id?: string;
  title: string;
  license_tag: string;
  created_at: string;
  version_count: number;
  latest_version_id?: string;
  latest_version_no?: number;
  latest_stage?: string;
  latest_page_count?: number;
  latest_ocr_applied?: boolean;
  latest_job_id?: string;
  latest_job_status?: string;
  latest_job_error?: string;
}

export interface IncidentRow {
  id: string;
  title: string;
  incident_date?: string;
  country_code?: string;
  industry_naics?: string;
  facility_type?: string;
  summary_text?: string;
  fatalities_count?: number;
  injuries_count?: number;
  verification_status: string;
  primary_doc_ver_id?: string;
  document_id?: string;
  source_agency?: string;
  license_tag?: string;
  verified_claims_count?: number;
  proposed_claims_count?: number;
  open_contradictions_count?: number;
  row_version: number;
}

export interface ClaimItem {
  id: string;
  incident_id?: string;
  incident_title?: string;
  source_agency?: string;
  claim_kind: string;
  subject_label: string;
  predicate: string;
  object_label: string;
  polarity: string;
  numeric_value?: number | null;
  numeric_unit?: string | null;
  span_match_score: number;
  nli_entail_prob?: number | null;
  nli_contra_prob?: number | null;
  nonconformity_score?: number | null;
  conformal_band: string;
  verification_status: string;
  row_version: number;
  etag?: string;
  citation?: Citation | null;
}

export interface GraphNode {
  id: string;
  label: string;
  type: string;
}

export interface GraphEdge {
  id: string;
  claim_id: string;
  source: string;
  target: string;
  relation: string;
  weight: number;
  status: string;
  page_no?: number;
  quote?: string;
}

export interface MotifCitationRef {
  claimId: string;
  documentVersionId: string;
  pageNo: number;
  quoteVerbatim: string;
}

export interface SharedMotif {
  motif: string;
  queryClaimId?: string;
  queryCitation?: MotifCitationRef | null;
  matchClaimId?: string;
  matchCitation?: MotifCitationRef | null;
}

export interface SimilarIncidentResult {
  incidentId: string;
  title: string;
  agency: string;
  industryNaics?: string | null;
  verificationStatus: string;
  fusedRrfScore: number;
  lexicalRank?: number | null;
  denseCosine?: number | null;
  causalMotifJaccard?: number | null;
  sharedFailedBarriers: string[];
  sharedCausalMotifs: SharedMotif[];
  keyDifferences: string[];
}

export interface ContradictionRow {
  id: string;
  conflict_type: string;
  rule_score?: number | null;
  nli_contra_score?: number | null;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  resolution_status: string;
  resolution_note?: string | null;
  row_version: number;
  a_subject: string;
  a_predicate: string;
  a_object: string;
  a_polarity: string;
  a_page?: number;
  a_quote?: string;
  a_incident: string;
  b_subject: string;
  b_predicate: string;
  b_object: string;
  b_polarity: string;
  b_page?: number;
  b_quote?: string;
  b_incident: string;
}

export interface AuditRow {
  id: number;
  occurred_at: string;
  actor_email?: string;
  actor_role?: string;
  action: string;
  entity_type: string;
  entity_id: string;
  before_json?: string | null;
  after_json?: string | null;
  trace_id?: string | null;
}

export interface ChecklistSummary {
  id: string;
  title: string;
  target_context?: string | null;
  status: string;
  created_at: string;
  approved_at?: string | null;
  item_count: number;
}

export interface ChecklistItemDetail {
  id: string;
  source_claim_id: string;
  item_text: string;
  sort_order: number;
  source_claim_status: string;
  subject_label: string;
  predicate: string;
  object_label: string;
  page_no?: number | null;
  quote_verbatim?: string | null;
}

export interface AdminUserRow {
  id: string;
  email: string;
  display_name: string;
  role: Role;
  is_active: boolean;
  external_sub?: string | null;
  failed_login_attempts?: number;
  locked_until?: string | null;
  created_at: string;
}
