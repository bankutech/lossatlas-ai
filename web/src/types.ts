export type Role = 'VIEWER' | 'ENGINEER' | 'REVIEWER' | 'ADMIN';

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  mustChangePassword?: boolean;
}

export interface AuthConfig {
  authMode: string;
  localEnabled: boolean;
  entraEnabled: boolean;
  entraTenantId?: string | null;
  entraClientId?: string | null;
  showDevSeedHint: boolean;
  maxUploadBytes: number;
  maxPdfPages: number;
  validAgencies: string[];
  validStages: string[];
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
  documentId?: string | null;
  documentVersionId: string;
  pageNo: number;
  quoteVerbatim: string;
  charStart?: number | null;
  charEnd?: number | null;
  bbox?: Bbox | null;
}

export interface DocumentRow {
  id: string;
  sourceAgency: string;
  externalRefId?: string | null;
  title: string;
  licenseTag: string;
  createdAt: string;
  versionCount: number;
  latestVersionId?: string | null;
  latestVersionNo?: number | null;
  latestStage?: string | null;
  latestPageCount?: number | null;
  latestOcrApplied?: boolean | null;
  latestSha256Hex?: string | null;
  latestJobId?: string | null;
  latestJobStatus?: string | null;
  latestJobError?: string | null;
  latestJobErrorDetail?: string | null;
  latestJobProgressStage?: string | null;
  latestJobProgressPct?: number | null;
  incidentId?: string | null;
}

export interface JobStatus {
  id: string;
  documentVersionId: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  workerId?: string | null;
  leaseExpiresAt?: string | null;
  nextRunAt?: string | null;
  heartbeatAt?: string | null;
  progressStage?: string | null;
  progressPct: number;
  errorCode?: string | null;
  errorDetail?: string | null;
  traceId?: string | null;
  createdAt: string;
  updatedAt: string;
  incidentId?: string | null;
}

export interface IncidentRow {
  id: string;
  title: string;
  incidentDate?: string | null;
  countryCode?: string | null;
  industryNaics?: string | null;
  facilityType?: string | null;
  summaryText?: string | null;
  fatalitiesCount?: number | null;
  injuriesCount?: number | null;
  verificationStatus: string;
  primaryDocVerId?: string | null;
  documentId?: string | null;
  sourceAgency?: string | null;
  licenseTag?: string | null;
  embeddingModel?: string | null;
  verifiedClaimsCount: number;
  proposedClaimsCount: number;
  openContradictionsCount: number;
  rowVersion: number;
  createdAt: string;
}

export interface IncidentDetail extends IncidentRow {
  documentTitle?: string | null;
  pageCount?: number | null;
  versionNo?: number | null;
  docStage?: string | null;
  isOcrApplied?: boolean | null;
  updatedAt: string;
}

export interface ClaimItem {
  id: string;
  incidentId?: string | null;
  incidentTitle?: string | null;
  sourceAgency?: string | null;
  claimKind: string;
  subjectLabel: string;
  predicate: string;
  objectLabel: string;
  polarity: string;
  numericValue?: number | null;
  numericUnit?: string | null;
  eventTimeIso?: string | null;
  spanMatchScore: number;
  nliEntailProb?: number | null;
  nliContraProb?: number | null;
  nonconformityScore?: number | null;
  conformalBand: string;
  verificationStatus: string;
  rowVersion: number;
  etag?: string | null;
  createdAt?: string | null;
  citationCount: number;
  citation?: Citation | null;
}

export interface ProvenanceSpan {
  id: string;
  claimId: string;
  documentVersionId: string;
  blockId: string;
  pageNo: number;
  charStart: number;
  charEnd: number;
  quoteVerbatim: string;
  bbox?: Bbox | null;
}

export interface ReviewDecisionHistory {
  id: string;
  claimId: string;
  reviewerId: string;
  decision: string;
  previousStatus: string;
  newStatus: string;
  editedPayload?: Record<string, unknown> | null;
  rationale: string;
  createdAt: string;
  reviewerName: string;
}

export interface ClaimProvenanceResponse {
  claim: ClaimItem;
  documentId?: string | null;
  extractionRun?: Record<string, unknown> | null;
  evidenceSpans: ProvenanceSpan[];
  decisions: ReviewDecisionHistory[];
}

export interface GraphNode {
  id: string;
  label: string;
  type: string;
}

export interface GraphEdge {
  id: string;
  claimId: string;
  source: string;
  target: string;
  relation: string;
  weight: number;
  status: string;
  pageNo?: number | null;
  quote?: string | null;
}

export interface MotifCitationRef {
  claimId: string;
  documentVersionId: string;
  pageNo: number;
  quoteVerbatim: string;
}

export interface SharedMotif {
  motif: string;
  queryClaimId?: string | null;
  queryCitation?: MotifCitationRef | null;
  matchClaimId?: string | null;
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

export interface SearchSimilarResponse {
  queryMode: string;
  epistemicNotice: string;
  latencyMs: number;
  embedderModel: string;
  results: SimilarIncidentResult[];
  embeddingSpaceWarning?: string | null;
}

export interface ContradictionRow {
  id: string;
  conflictType: string;
  ruleScore?: number | null;
  nliContraScore?: number | null;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  resolutionStatus: string;
  resolutionNote?: string | null;
  rowVersion: number;
  createdAt: string;
  claimAId: string;
  claimAIncidentId: string;
  aSubject: string;
  aPredicate: string;
  aObject: string;
  aPolarity: string;
  aNum?: number | null;
  aUnit?: string | null;
  aPage?: number | null;
  aQuote?: string | null;
  aIncident: string;
  claimBId: string;
  claimBIncidentId: string;
  bSubject: string;
  bPredicate: string;
  bObject: string;
  bPolarity: string;
  bNum?: number | null;
  bUnit?: string | null;
  bPage?: number | null;
  bQuote?: string | null;
  bIncident: string;
}

export interface InsightsSummary {
  documentsCount: number;
  incidentsCount: number;
  verifiedClaimsCount: number;
  needsReviewClaimsCount: number;
  proposedHighClaimsCount: number;
  abstainedClaimsCount: number;
  openContradictionsCount: number;
  activeJobsCount: number;
  failedPermanentJobsCount: number;
}

export interface PatternItem {
  canonicalName: string;
  entityType: string;
  verifiedIncidentCount: number;
  proposedIncidentCount: number;
}

export interface SystemStatus {
  apiStatus: string;
  databaseStatus: string;
  aiServiceReachable: boolean;
  neuralReady: boolean;
  degradedFallback: boolean;
  embedderModel?: string | null;
  verifierModel?: string | null;
  ocrAvailable: boolean;
  failedPermanentJobsCount: number;
  openContradictionsCount: number;
  mismatchedEmbedderDocsCount: number;
}

export interface AuditRow {
  id: number;
  occurredAt: string;
  actorUserId?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  beforeJson?: string | null;
  afterJson?: string | null;
  traceId?: string | null;
}

export interface ChecklistSummary {
  id: string;
  title: string;
  targetContext?: string | null;
  status: string;
  createdAt: string;
  approvedAt?: string | null;
  itemCount: number;
}

export interface ChecklistItemDetail {
  id: string;
  sourceClaimId: string;
  itemText: string;
  sortOrder: number;
  sourceClaimStatus: string;
  subjectLabel: string;
  predicate: string;
  objectLabel: string;
  pageNo?: number | null;
  quoteVerbatim?: string | null;
}

export interface AdminUserRow {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  isActive: boolean;
  externalSub?: string | null;
  failedLoginAttempts: number;
  lockedUntil?: string | null;
  mustChangePassword: boolean;
  createdAt: string;
}
