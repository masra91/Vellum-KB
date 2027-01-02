/**
 * @vellum/core — Canonical Shared Contracts for Vellum MCP-only + Human Viewer (v1).
 *
 * Single source of truth shared across:
 *   - packages/core        (pure domain logic, FTS5 index, InMemorySpaceStore, synthetic vault)
 *   - packages/mcp-server  (Streamable HTTP MCP server + Human Viewer REST API)
 *   - packages/azure-store (Azure Table Storage EGT + Blob adapter + federated auth + Bicep IaC)
 *   - packages/web         (Upgraded warm-vellum Human Viewer SPA)
 *
 * Multi-tenant & shared-partition ready from Day 1 (`tenantId` + `spaceId` + `members[]` ACLs),
 * fail-closed to a single allowlisted Principal in v1.
 */

// ---------------------------------------------------------------------------
// 1. Identity, Multi-Tenancy, Partitioning & ACLs
// ---------------------------------------------------------------------------

export type TenantId = string;
export type SpaceId = string;
export type PrincipalId = string;
export type AuthProvider = 'microsoft' | 'google' | 'apple' | 'api_token';

export type SpaceVisibility = 'private' | 'shared';
export type SpaceRole = 'owner' | 'editor' | 'reader' | 'worker';

export type ConnectionScope =
  | 'read'
  | 'read_sources'
  | 'add_source'
  | 'suggest'
  | 'queue_read'
  | 'queue_work'
  | 'queue_admin'
  | 'audit_read'
  | 'review_answer'
  | 'review_decide'
  | 'admin';

/** Selectable per-space role sets. Worker and companion grant independent capabilities. */
export const SPACE_PERMISSION_CHOICES = ['none', 'read', 'worker', 'companion', 'worker+companion'] as const;
export type SpacePermissionSet = (typeof SPACE_PERMISSION_CHOICES)[number] | 'admin';

/** Accepted values in stored records and requests. Legacy write is normalized on read and write. */
export const SPACE_PERMISSIONS = [...SPACE_PERMISSION_CHOICES, 'admin', 'write'] as const;
export type SpacePermission = (typeof SPACE_PERMISSIONS)[number];

export const SPACE_PERMISSION_LABELS: Readonly<Record<SpacePermissionSet, string>> = {
  none: 'No access',
  read: 'Read only',
  worker: 'Worker',
  companion: 'Companion',
  'worker+companion': 'Worker + Companion',
  admin: 'Admin (legacy)',
};

export interface PrincipalContext {
  tenantId: TenantId;
  principalId: PrincipalId;
  displayName: string;
  authMethod: AuthProvider;
  /** Stable identifier of the agent/client connection (never agent-self-asserted). */
  connectionId: string;
  /** Owner-chosen name of the connection, when it has one. For display only. */
  connectionName?: string;
  /** The sign-in this request used, for a managed connection. See `McpConnectionRecord.sessionGeneration`. */
  sessionGeneration?: number;
  /** Verified provider issuer + subject when authenticated via OIDC/session. */
  federated?: {
    provider: Exclude<AuthProvider, 'api_token'>;
    issuer: string;
    subject: string;
  };
  /** Spaces this connection/session is permitted to access ('*' only for owner session). */
  allowedSpaces: string[];
  scopes: ConnectionScope[];
  /**
   * Per-space role sets of a managed connection. When present they are authoritative: an unlisted
   * space is `none`, and `scopes` is only the union across spaces, never authority in one space.
   */
  spacePermissions?: Record<SpaceId, SpacePermission>;
  /** True when the connection is a trusted direct-add source (else new agent sources wait for review). */
  trustedDirectAdd?: boolean;
}

export interface SpaceMember {
  principalId: PrincipalId;
  role: SpaceRole;
  addedAt: string;
  addedBy: PrincipalId;
}

export interface CreateSpaceInput {
  spaceId?: SpaceId;
  name: string;
  description?: string;
  visibility?: SpaceVisibility;
}

export interface GraphGeneration {
  id: string;
  status: 'building' | 'active' | 'archived';
  createdAt: string;
  createdBy: PrincipalId;
  model?: string;
  notes?: string;
  previousGenerationId?: string;
}

export interface GenerationList {
  activeGenerationId: string;
  generations: GraphGeneration[];
}

export interface StartRebuildInput {
  spaceId: SpaceId;
  why: string;
  enqueue?: boolean;
  model?: string;
  notes?: string;
}

export interface CompareGenerationsInput {
  spaceId: SpaceId;
  baselineId?: string;
  candidateId: string;
}

export interface SwitchGenerationInput {
  spaceId: SpaceId;
  generationId: string;
  why: string;
}

export interface ExtractionRunMetadata {
  runId: string;
  agent: string;
  model: string;
  instructionHash: string;
  inputRefs: Array<{ id: string; textVersion?: number }>;
  generationId: string;
}

interface DerivedRecord {
  /** Absent only on legacy records in gen_0. */
  generationId?: string;
  run?: ExtractionRunMetadata;
}

export interface GenerationComparison {
  baselineId: string;
  candidateId: string;
  addedClaims: ClaimRecord[];
  missingClaims: ClaimRecord[];
  changedClaims: Array<{ before: ClaimRecord; after: ClaimRecord }>;
  changedEntities: Array<{ before: EntityRecord; after: EntityRecord }>;
  entitySummary: { baseline: number; candidate: number };
  linkSummary: { baseline: number; candidate: number };
  runs: Record<'baseline' | 'candidate', Array<ExtractionRunMetadata & {
    entities: number; claims: number; links: number;
  }>>;
}

export interface SpaceRecord extends Partial<GenerationList> {
  tenantId: TenantId;
  spaceId: SpaceId;
  name: string;
  description?: string;
  ownerId: PrincipalId;
  visibility: SpaceVisibility;
  members: SpaceMember[];
  /** Monotonic commit sequence for optimistic concurrency & index freshness. */
  headSequence: number;
  /** Sequence covered by the latest built SQLite FTS5 snapshot. */
  indexSequence: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectionTokenRecord {
  tenantId: TenantId;
  principalId: PrincipalId;
  connectionId: string;
  label: string;
  /** SHA-256 hex digest of the raw bearer token. Raw token is NEVER stored. */
  tokenHash: string;
  allowedSpaces: SpaceId[];
  scopes: ConnectionScope[];
  /** When present, `allowedSpaces` and `scopes` are derived from this map. */
  spacePermissions?: Record<SpaceId, SpacePermission>;
  dailyItemQuota: number;
  trustedDirectAdd: boolean;
  enabled: boolean;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
}

export type ConnectionKind = 'oauth' | 'bearer';

/** Who granted a permission. */
export type PermissionGrantSource = 'owner';

/**
 * A lasting agent the owner approved. Its `connectionId` survives reconnecting, so history, claims
 * and idempotency receipts stay with it. Read live on every request, so edits and revocation are immediate.
 */
export interface McpConnectionRecord {
  connectionId: string;
  tenantId: TenantId;
  /** The owner. Only this principal may see, change, revoke or reconnect the agent. */
  principalId: PrincipalId;
  kind: ConnectionKind;
  name: string;
  clientOrigin: string;
  clientLabel: string;
  /** Only granted spaces are listed. Every other space, including future ones, is `none`. */
  spacePermissions: Record<SpaceId, SpacePermission>;
  /** Only explicitly trusted spaces are present. Absence means review is required. */
  trustedDirectAdd?: Record<SpaceId, boolean>;
  /** Where each entry of `spacePermissions` came from. Records saved without it were granted by the owner. */
  permissionSources?: Record<SpaceId, PermissionGrantSource>;
  /**
   * The current sign-in. Each reconnect increments it, and tokens from any other generation are dead.
   * Records saved without it are at generation 1.
   */
  sessionGeneration?: number;
  /** When the owner last attached a new sign-in to this agent. */
  reconnectedAt?: string;
  status: 'active' | 'revoked';
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}

export interface CreateConnectionInput {
  connectionId?: string;
  kind: ConnectionKind;
  name: string;
  clientOrigin: string;
  clientLabel: string;
  spacePermissions: Record<SpaceId, SpacePermission>;
  expiresAt?: string;
  why?: string;
}

/** A new sign-in for an existing agent. Its id, name and permissions stay as they are. */
export interface ReconnectConnectionInput {
  connectionId: string;
  clientOrigin: string;
  clientLabel: string;
  expiresAt: string;
  why?: string;
}

export interface UpdateConnectionGrantsInput {
  connectionId: string;
  name?: string;
  /** Patch trust only for the supplied spaces. Removing write permission also removes trust. */
  trustedDirectAdd?: Record<SpaceId, boolean>;
  /** Replaces the whole map. Omitted spaces become `none`. */
  spacePermissions: Record<SpaceId, SpacePermission>;
  why?: string;
}

// ---------------------------------------------------------------------------
// 2. Knowledge Base Domain Records
// ---------------------------------------------------------------------------

export type SourceKind = 'note' | 'article' | 'meeting' | 'clip' | 'document' | 'agent-note';
export type SourceStatus = 'accepted' | 'pending_review' | 'blocked' | 'deleted';

export type ExtractionStatus = 'ready' | 'pending_extraction' | 'needs_ocr' | 'failed';
export type ExtractionMethod =
  | 'inline_text'
  | 'backend_parser'
  | 'pdf_text_layer'
  | 'agent_ocr'
  | 'none';

export interface ExtractedPageAnchor {
  page: number;
  text: string;
  section?: string;
}

/** Where a page starts and ends in the text of its version. */
export interface SourcePageAnchor {
  page: number;
  startOffset: number;
  endOffset: number;
  section?: string;
}

/** One extraction of a file's text. Neither the entry nor its text changes once saved. */
export interface SourceTextVersion {
  version: number;
  /** Blob path of this version's text (`text.txt` for version 1, then `text-v2.txt` and so on). */
  blobRef?: string;
  /** SHA-256 of the text itself, not of the original file. */
  sha256: string;
  method: ExtractionMethod;
  /** The time and author are absent for a transcription saved before versions were recorded. */
  extractedAt?: string;
  extractedByPrincipalId?: PrincipalId;
  extractedByConnectionId?: string;
  /** The job that supplied the text. Absent when it was extracted on upload. */
  workItemId?: string;
  /** Absent when unknown, or when a long history leaves no room for them. */
  pages?: SourcePageAnchor[];
  pageCount?: number;
}

export interface SourceTiming {
  effectiveAt?: string;
  /** Recorded end of validity. Search ranking does not use it. */
  effectiveUntil?: string;
  supersedesSourceId?: string;
  supersededBySourceId?: string;
}

/** Where and when a web source was captured. Absent on sources that predate these fields. */
export interface WebSourceMetadata {
  /** http(s) address of the captured page. */
  url?: string;
  /** ISO-8601 time the content was captured. */
  capturedAt?: string;
}

export const ARTIFACT_KINDS = ['converted', 'compressed', 'transcoded', 'thumbnail'] as const;
export type ArtifactKind = typeof ARTIFACT_KINDS[number];

interface WorkerOutput {
  workItemId: string;
  agent: string;
  producedBy: PrincipalId;
  method: string;
  createdAt: string;
  version: number;
}

export interface SourceDescription extends WorkerOutput {
  kind: 'description';
  text: string;
}

export interface SourceArtifact extends WorkerOutput {
  artifactId: string;
  kind: ArtifactKind;
  blobRef: string;
  filename: string;
  mimeType: string;
  byteLength: number;
  contentHash: string;
}

/** A transfer can prove possession of a lease without exposing the lease token. */
export interface ArtifactGrant {
  workItemId: string;
  leaseHash: string;
  sourceId: string;
  artifactKind: ArtifactKind;
  method: string;
}

export interface SourceRecord extends SourceTiming, WebSourceMetadata {
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  title: string;
  kind: SourceKind;
  origin: string;
  status: SourceStatus;
  authoredByAgent: boolean;
  addedBy: PrincipalId;
  connectionId: string;
  tags?: string[];
  contentHash: string;
  byteLength: number;
  /** Storage pointer (e.g. blob path) for the immutable raw payload. */
  blobRef: string;
  /** Short plain-text preview (never used to replace immutable raw content). */
  preview: string;
  /** MIME type of the original source payload (defaults to text/plain for inline notes). */
  mimeType?: string;
  /** Sanitized original upload filename when ingested as a file source. */
  originalFilename?: string;
  /** Blob path to the immutable uploaded binary original (`sources/<id>/original`). */
  originalBlobRef?: string;
  /** Blob path to the current searchable text (`sources/<id>/text.txt`, `text-v2.txt` or legacy `raw.txt`). */
  textBlobRef?: string;
  /** Number of the current text version. A ready file without one has only version 1. */
  extractionVersion?: number;
  /** Every text version, oldest first. Absent on files saved before versions were recorded, and in summaries. */
  textVersions?: SourceTextVersion[];
  /** Discovery only. Never part of rawContent, OCR, or claim evidence. */
  sourceDescriptions?: SourceDescription[];
  artifacts?: SourceArtifact[];
  /** Current text-extraction lifecycle state for binary/file sources. */
  extractionStatus?: ExtractionStatus;
  /** How the derived text was obtained. */
  extractionMethod?: ExtractionMethod;
  /** Number of pages when known (e.g. PDF or multi-page OCR). */
  pageCount?: number;
  /** Optional page/section anchors for derived text. */
  pages?: ExtractedPageAnchor[];
  idempotencyKey?: string;
  /** False when a file was added with automatic extraction off. Absent means on. */
  autoEnqueueExtract?: boolean;
  /** Set when this source is the owner's answer to a review question. `addedBy` and `connectionId` say who passed it on. */
  answerToReviewId?: string;
  /** The records that question was about. */
  answerToSubjectIds?: string[];
  createdAt: string;
}

export interface EntityRecord extends DerivedRecord {
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  kind: string;
  name: string;
  aliases: string[];
  summary: string;
  tags: string[];
  reviewState: 'unreviewed' | 'reviewed' | 'disputed';
  derivedFrom: string[]; // source IDs
  createdAt: string;
  updatedAt: string;
  version: number;
  /** Retired IDs forward through this pointer until the merge that retired them is undone. */
  mergedIntoEntityId?: string;
  mergedAt?: string;
  mergedByReviewId?: string;
}

export type ClaimStatus = 'fact' | 'interpretation' | 'hypothesis';

export interface ClaimQuote {
  sourceId: string;
  quote: string;
  startOffset?: number;
  endOffset?: number;
  /** The file text version that holds this quote. Recorded on commit when omitted. */
  textVersion?: number;
}

/** Records withdrawn by the owner retain a reference to the undo audit. */
export interface UndoStamp {
  undoneAt?: string;
  undoneByAuditId?: string;
}

export interface Supersession extends UndoStamp {
  supersededAt?: string;
  /** The job whose results replaced this record. */
  supersededByWorkItemId?: string;
}

export interface ClaimRecord extends Supersession, DerivedRecord {
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  subjectEntityId: string;
  statement: string;
  status: ClaimStatus;
  reviewState: 'unreviewed' | 'reviewed' | 'disputed' | 'superseded';
  quotes: ClaimQuote[];
  derivedFrom: string[]; // source IDs
  relatedEntityIds: string[];
  contradictsClaimIds?: string[];
  supersededByDirectiveId?: string;
  /** Claims that now state this fact or cite the same quote. Empty when the new reading has no counterpart. */
  replacedByClaimIds?: string[];
  previousUpdatedAt?: string;
  createdByConnection: string;
  workItemId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LinkRecord extends Supersession, DerivedRecord {
  workItemId?: string;
  previouslyUnmarked?: true;
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  fromEntityId: string;
  toEntityId: string;
  relation: string;
  reason: string;
  sourceIds: string[];
  reviewState: 'unreviewed' | 'reviewed' | 'superseded';
  /** Links that now record this relation. Empty when the new reading has no counterpart. */
  replacedByLinkIds?: string[];
  /** A relationship between records that now name the same entity. Kept by ID for provenance and undo. */
  collapsedByEntityMerge?: true;
  createdAt: string;
}

export type DirectiveKind =
  | 'correction'
  | 'disambiguation'
  | 'consolidation'
  | 'contradiction'
  | 'guidance';

/**
 * What a directive was about, recorded when it was proposed. IDs of claims and entities change when a space is
 * rebuilt, so the directive also keeps its sources, wording and subject. Directives saved without these are matched
 * through `targetId` for as long as that record exists.
 */
export interface DirectiveAnchor {
  /** `targetId`, and any other claims this correction superseded. */
  targetIds?: string[];
  targetSourceIds?: string[];
  /** The statement and quotes of a target claim, shortened when long. */
  targetStatement?: string;
  targetQuotes?: Array<Pick<ClaimQuote, 'sourceId' | 'quote'>>;
  /** The target entity, or the subject of the target claim. Name and kind are normalized for matching. */
  targetEntity?: { id: string; name: string; kind: string };
}

export interface DirectiveRecord extends DirectiveAnchor {
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  kind: DirectiveKind;
  targetId: string;
  summary: string;
  payload: Record<string, unknown>;
  status: 'pending_review' | 'accepted' | 'rejected';
  proposedBy: PrincipalId;
  connectionId: string;
  idempotencyKey?: string;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: PrincipalId;
}

export interface ReviewOption {
  id: string;
  label: string;
  description?: string;
  effect?: string;
}

export const STANDALONE_QUESTION_KINDS = [
  'clarification', 'missing_permission', 'missing_info', 'explore_suggestion',
] as const;
export type StandaloneQuestionKind = typeof STANDALONE_QUESTION_KINDS[number];
export type ReviewKind = StandaloneQuestionKind | 'entity_merge' | 'contradiction' |
  'directive' | 'source_approval' | 'disambiguation' | 'restore_claim';

export interface ReviewRecord {
  /** Graph-specific worker decisions stay with the graph, free-text answers are shared. */
  generationId?: string;
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  kind: ReviewKind;
  status: 'open' | 'resolved' | 'dismissed';
  question: string;
  detail: string;
  subjectIds: string[];
  sourceIds: string[];
  options: ReviewOption[];
  raisedByConnection: string;
  workItemId?: string;
  /** Queued jobs to hold until this question is decided. */
  waitingWorkItemIds?: string[];
  claimedByPrincipalId?: PrincipalId;
  claimedByConnectionId?: string;
  claimExpiresAt?: string;
  createdAt: string;
  /** The owner's exact words, also saved as the source `answerSourceId`. Never set on approvals. */
  answerText?: string;
  answerSourceId?: string;
  /** The pair and evidence present when a merge was declined. */
  declinedEntityMerge?: { pair: [string, string]; sourceIds: string[] };
  /** The timestamp of an undo. The original decision remains in resolution. */
  mergeUndoneAt?: string;
  resolution?: {
    /** Absent when a question was answered only in words. */
    optionId?: string;
    note?: string;
    /** Only a reason the decider gave separately. The audit entry always has one. */
    why?: string;
    resolvedBy: PrincipalId;
    resolvedAt: string;
  };
}

export interface CitationRef {
  sourceId: string;
  quote: string;
  claimId?: string;
  entityId?: string;
  /** Check only this text version. Defaults to the version the claim cites, then the current text, then version 1. */
  textVersion?: number;
}

export interface CitationCheckResult {
  citation: CitationRef;
  valid: boolean;
  sourceExists: boolean;
  quoteMatched: boolean;
  claimExists?: boolean;
  entityExists?: boolean;
  reason?: string;
}

// ---------------------------------------------------------------------------
// 3. Transactional Work Queue
// ---------------------------------------------------------------------------

export type WorkItemType =
  | 'extract_source'
  | 'extract_text'
  | 'describe_media'
  | 'convert_document'
  | 'compress_media'
  | 'transcode_media'
  | 'resolve_entities'
  | 'verify_claims'
  | 'compose_summary'
  | 'reprocess_source'
  | 'custom';

export type WorkItemStatus =
  | 'queued'
  | 'leased'
  | 'done'
  | 'needs_review'
  | 'dead_letter'
  | 'cancelled';

export interface WorkErrorRecord {
  attempt: number;
  at: string;
  connectionId: string;
  message: string;
  retryable: boolean;
}

export interface WorkItem extends UndoStamp {
  /** Ordinary jobs are pinned to the graph current at enqueue time. */
  generationId?: string;
  /** Rebuild jobs and their descendants require an explicit model. */
  targetGenerationId?: string;
  instructionHash?: string;
  leasedInputs?: ExtractionRunMetadata['inputRefs'];
  updatedSequence?: number;
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  type: WorkItemType;
  status: WorkItemStatus;
  priority: number; // higher = sooner
  depth: number; // max 2 to prevent runaway work multiplication
  inputRefs: string[]; // source/entity IDs handed to the worker
  instructionVersion: string;
  payload: Record<string, unknown>;
  dependsOn: string[];
  parentWorkItemId?: string;
  baseSequence: number;
  attempt: number;
  maxAttempts: number;
  leaseToken?: string;
  leasedByConnection?: string;
  leasedByPrincipal?: PrincipalId;
  leasedAt?: string;
  leaseExpiresAt?: string;
  availableAt: string;
  etag: string;
  idempotencyKey?: string;
  resultArtifactRef?: string;
  commitSequence?: number;
  errors: WorkErrorRecord[];
  createdBy: PrincipalId;
  createdAt: string;
  updatedAt: string;
}

export interface AgentClaimedMeta {
  model?: string;
  effort?: string;
  agentProgram?: string;
  agentVersion?: string;
  toolsUsed?: string[];
  tokensUsed?: number;
}

export interface EnqueueWorkInput {
  /** Store-only owner selection for a partial rebuild. Workers inherit their parent job's target. */
  targetGenerationId?: string;
  spaceId: SpaceId;
  type: WorkItemType;
  inputRefs: string[];
  payload?: Record<string, unknown>;
  priority?: number;
  dependsOn?: string[];
  parentWorkItemId?: string;
  instructionVersion?: string;
  maxAttempts?: number;
  idempotencyKey?: string;
  why?: string;
}

export interface EnqueueWorkResult {
  workItem: WorkItem;
  /** An identical job was already open. It is returned as is, and no new job was created. */
  alreadyOpen?: true;
  idempotentReplay: boolean;
  auditEntryId: string;
}

export interface ClaimWorkInput {
  spaceId: SpaceId;
  capabilities?: WorkItemType[];
  leaseSeconds?: number;
  why?: string;
}

/** An existing entity, handed to a worker so it can reuse the ID instead of creating a duplicate. */
export interface WorkerEntity {
  id: string;
  name: string;
  kind: string;
  aliases: string[];
  summary: string;
  /** IDs of the sources the stored entity came from. A commit adds to the stored list. */
  derivedFrom: string[];
  /** Set when the summary, alias list or source list was shortened to fit. Do not write a shortened value back. */
  shortened?: true;
}

export interface WorkerClaim {
  id: string;
  statement: string;
  status: ClaimStatus;
  reviewState: ClaimRecord['reviewState'];
  /** `fencedQuote` holds the verbatim quote inside untrusted-source delimiters. */
  quotes: Array<{ sourceId: string; fencedQuote: string }>;
}

export interface WorkerInputEntity extends WorkerEntity {
  claims: WorkerClaim[];
  links?: Pick<LinkRecord, 'id' | 'fromEntityId' | 'toEntityId' | 'relation' | 'reason' | 'sourceIds'>[];
}

/** A review the owner has decided, relevant to the claimed job. */
export interface AnsweredQuestion {
  reviewId: string;
  kind: ReviewRecord['kind'];
  question: string;
  detail: string;
  /** Absent when the owner answered only in words. */
  chosenOptionId?: string;
  chosenOptionLabel?: string;
  /** The owner's exact words, never shortened. Quote them from the source `answerSourceId`. */
  answerText?: string;
  answerSourceId?: string;
  resolutionNote?: string;
  resolvedAt: string;
  resolvedBy: PrincipalId;
  /** Set when the question, detail, chosen option label or note was shortened to fit. */
  shortened?: true;
}

/** A correction, guidance or other directive the owner accepted, relevant to the claimed job. */
export interface WorkerContextDirective {
  id: string;
  kind: DirectiveKind;
  targetId: string;
  summary: string;
  /** Left out when too large. */
  payload?: Record<string, unknown>;
  /** The claim the directive is about, as it was worded. For a correction, this is the wrong statement. */
  targetStatement?: string;
  targetEntityId?: string;
  acceptedAt?: string;
  /** Set when the summary, statement or payload was shortened or left out to fit. */
  shortened?: true;
}

export interface ClaimWorkResult {
  workItem: WorkItem;
  instructions: string;
  sources: Array<{
    id: string;
    title: string;
    fencedContent: string;
  }>;
  /** Entities named in `workItem.inputRefs`, with their active claims and links. */
  entities: WorkerInputEntity[];
  /** Other existing entities whose name or alias appears in the source text. */
  matchedEntities: WorkerEntity[];
  answeredQuestions: AnsweredQuestion[];
  /** Accepted directives about the inputs, their claims or the matched entities. */
  acceptedDirectives: WorkerContextDirective[];
  /** True when anything above was left out or shortened to stay within the size limit. */
  contextTruncated: boolean;
  /** Number of relevant records left out entirely. */
  omitted: { entities: number; claims: number; reviews: number; directives: number; links?: number };
}

export interface HeartbeatWorkInput {
  spaceId: SpaceId;
  workItemId: string;
  leaseToken: string;
  extendSeconds?: number;
  why?: string;
}

export interface WorkCommitEntityInput {
  id?: string;
  kind: string;
  name: string;
  aliases?: string[];
  confirmDistinct?: boolean;
  distinctReason?: string;
  summary?: string;
  tags?: string[];
  derivedFrom: string[];
}

export interface WorkCommitClaimInput {
  subjectEntityId: string;
  statement: string;
  status: ClaimStatus;
  quotes: ClaimQuote[];
  relatedEntityIds?: string[];
  contradictsClaimIds?: string[];
}

export interface WorkCommitLinkInput {
  fromEntityId: string;
  toEntityId: string;
  relation: string;
  reason: string;
  sourceIds: string[];
}

export interface WorkCommitReviewInput {
  kind: ReviewRecord['kind'];
  question: string;
  detail: string;
  subjectIds: string[];
  sourceIds: string[];
  options: ReviewOption[];
}

export interface WorkCommitExtractedTextInput {
  sourceId: string;
  text: string;
  pages?: ExtractedPageAnchor[];
  method?: 'agent_ocr' | 'backend_parser';
}

export interface CommitProblem {
  field: string;
  code: string;
  message: string;
  fix: string;
  details?: unknown;
}

export interface CommitPreview {
  dryRun: true;
  valid: boolean;
  problems: CommitProblem[];
  /** Claims that would be held for the owner instead of published. */
  violatedCorrections: { field: string; directiveId: string }[];
}

export interface RequeueWorkResult {
  workItem: WorkItem;
  /** The job was already queued, so nothing changed. */
  alreadyOpen?: true;
  auditEntryId: string;
}

export interface UndoWorkCommitInput {
  workItemId: string;
  why: string;
}

export interface CommitDependencies {
  dependentWorkItemIds: string[];
  dependentEntityIds: string[];
  dependentClaimIds: string[];
  dependentLinkIds: string[];
  dependentReviewIds: string[];
  dependentDirectiveIds: string[];
}

export type UndoWorkCommitResult = { workItemId: string } & (
  | { undone: true; idempotentReplay: boolean; auditEntryId: string }
  | ({ undone: false; code: 'DEPENDENT_WORK' } & CommitDependencies)
);

export interface CommitWorkInput {
  model?: string;
  dryRun?: boolean;
  spaceId: SpaceId;
  workItemId: string;
  leaseToken: string;
  idempotencyKey: string;
  /** Revision used to check entity updates. Defaults to the revision at claim time. */
  expectedBaseSequence?: number;
  why?: string;
  result: {
    entities?: WorkCommitEntityInput[];
    claims?: WorkCommitClaimInput[];
    links?: WorkCommitLinkInput[];
    reviews?: WorkCommitReviewInput[];
    followUpWork?: Array<Omit<EnqueueWorkInput, 'spaceId' | 'parentWorkItemId' | 'targetGenerationId'>>;
    extractedText?: WorkCommitExtractedTextInput;
    description?: { sourceId: string; text: string; method: string };
    /** IDs returned by successful uploads under this lease. */
    artifacts?: string[];
    summary?: string;
  };
  agentMeta?: AgentClaimedMeta;
}

/** A preview saves nothing, so it needs no key. A key given here is checked as a real commit would. */
export type CommitPreviewInput = Omit<CommitWorkInput, 'dryRun' | 'idempotencyKey'> & { dryRun: true; idempotencyKey?: string };

export interface CommitWorkResult {
  workItemId: string;
  commitSequence: number;
  idempotentReplay: boolean;
  savedEntityIds: string[];
  /** Retired IDs used in entity, claim or link writes, mapped to their active survivor. */
  redirectedEntityIds?: Record<string, string>;
  savedClaimIds: string[];
  savedLinkIds: string[];
  raisedReviewIds: string[];
  /** One ID per requested follow-up, in order. */
  enqueuedWorkIds: string[];
  /** The follow-up IDs that were already open, so no new job was created for them. */
  alreadyOpenWorkIds?: string[];
  auditEntryId: string;
}

export interface FailWorkInput {
  spaceId: SpaceId;
  workItemId: string;
  leaseToken: string;
  error: string;
  retryable: boolean;
  why?: string;
}

export interface QueueStats {
  spaceId: SpaceId;
  queued: number;
  leased: number;
  done: number;
  needsReview: number;
  deadLetter: number;
  cancelled: number;
  oldestQueuedAt: string | null;
}

// ---------------------------------------------------------------------------
// 4. Mandatory Append-Only Audit Trail
// ---------------------------------------------------------------------------

export type AuditAction =
  | 'kb.search'
  | 'kb.evidence'
  | 'kb.entity.read'
  | 'kb.connections.read'
  | 'kb.source.read_passage'
  | 'kb.changes.read'
  | 'kb.citations.check'
  | 'kb.source.add'
  | 'kb.source.upload_file'
  | 'kb.source.download_file'
  | 'kb.source.file_ref'
  | 'kb.source.extract_text'
  | 'kb.directive.add'
  | 'review.ask'
  | 'review.claim'
  | 'review.resolve'
  | 'queue.enqueue'
  | 'queue.claim'
  | 'queue.heartbeat'
  | 'queue.commit'
  | 'queue.undo_commit'
  | 'queue.fail'
  | 'queue.dead_letter'
  | 'queue.requeue'
  | 'audit.query'
  | 'generation.start'
  | 'generation.switch'
  | 'generation.compare'
  | 'generation.list'
  | 'index.rebuild'
  | 'space.create'
  | 'connection.create'
  | 'connection.reconnect'
  | 'connection.update_grants'
  | 'connection.revoke'
  | 'auth.denied';

export interface AuditEntry {
  tenantId: TenantId;
  spaceId: SpaceId;
  id: string;
  sequence: number;
  ts: string;
  action: AuditAction;
  principalId: PrincipalId;
  connectionId: string;
  /** Never blank. The caller's reason, or else a one-line account of what was done, such as the owner's words. */
  why: string;
  subjectIds: {
    sourceId?: string;
    entityId?: string;
    claimId?: string;
    reviewId?: string;
    directiveId?: string;
    workItemId?: string;
  };
  outcome: 'ok' | 'rejected' | 'idempotent_replay';
  /** Authoritative facts observed by Vellum server. */
  serverSeen: Record<string, unknown>;
  /** Unverified metadata self-reported by the calling agent (never trusted as proof). */
  agentClaimed?: AgentClaimedMeta;
}

export interface AuditQueryFilter {
  spaceId: SpaceId;
  action?: AuditAction;
  principalId?: PrincipalId;
  connectionId?: string;
  subjectId?: string;
  since?: string;
  until?: string;
  text?: string;
  /** Leave out entries that only record looking something up. */
  hideReads?: boolean;
  limit?: number;
  cursor?: string;
}

export interface AuditQueryResult {
  entries: AuditEntry[];
  totalMatched: number;
  nextCursor?: string;
}

// ---------------------------------------------------------------------------
// 5. Search & Viewer DTOs
// ---------------------------------------------------------------------------

export interface PassageOptions {
  quote?: string;
  query?: string;
  startOffset?: number;
  maxChars?: number;
  /** Read this text version instead of the current one. */
  textVersion?: number;
}

export interface SearchOptions {
  kinds?: SearchHitItem['kind'][];
  limit?: number;
  cursor?: string;
  currentOnly?: boolean;
  since?: string;
  until?: string;
  sortBy?: 'relevance' | 'recency';
  why?: string;
}

export interface SearchHitItem extends WebSourceMetadata, DerivedRecord {
  kind: 'entity' | 'claim' | 'source';
  id: string;
  title: string;
  snippet: string;
  matchKind?: 'description';
  /** Raw FTS5 BM25, lower is better. The response order also accounts for evidence and time. */
  rank: number;
  score?: number;
  termCoverage?: number;
  matchType?: 'exact' | 'alias' | 'partial';
  superseded?: boolean;
  effectiveAt?: string;
  entityKind?: string;
  reviewState?: string;
  sourceIds?: string[];
}

export interface EvidenceStrength {
  hasStrongEvidence: boolean;
  abstentionRecommended: boolean;
  abstentionReason?: string;
}

export interface SearchResponse extends EvidenceStrength {
  confidence: 'high' | 'medium' | 'low' | 'none';
  missingQueryTerms?: string[];
  totalMatched: number;
  hasMore: boolean;
  nextCursor?: string;
  spaceId: SpaceId;
  query: string;
  hits: SearchHitItem[];
  indexSequence: number;
  headSequence: number;
  elapsedMs: number;
}

export interface EvidenceBundle extends EvidenceStrength {
  spaceId: SpaceId;
  query: string;
  claims: Array<{
    claim: ClaimRecord;
    subjectName: string;
    quotes: Array<ClaimQuote & WebSourceMetadata & {
      sourceTitle: string;
      fencedContext: string;
    }>;
    disputed: boolean;
  }>;
}

export interface EntityPageOptions {
  /** Supply exactly one of entityId or query. */
  entityId?: string;
  query?: string;
  maxBytes?: number;
}

export interface PageSource extends WebSourceMetadata {
  sourceId: string;
  title: string;
  attribution: 'owner' | 'web' | 'document' | 'model_extraction';
  date: string;
  extractionMethod?: ExtractionMethod;
}

export interface EntityPage {
  status: 'found';
  entity: Pick<EntityRecord, 'id' | 'name' | 'kind' | 'aliases' | 'summary' | 'tags'>;
  resolvedFromEntityId?: string;
  facts: Array<Pick<ClaimRecord, 'id' | 'statement' | 'status' | 'reviewState'> & {
    date: string;
    quotes: Array<PageSource & Pick<ClaimQuote, 'quote' | 'textVersion'>>;
  }>;
  connections: Array<Pick<LinkRecord, 'id' | 'relation' | 'reason'> & {
    direction: 'incoming' | 'outgoing';
    entityId: string;
    name: string;
    sources: PageSource[];
  }>;
  directives: Array<Pick<DirectiveRecord, 'id' | 'kind' | 'summary' | 'targetId' | 'resolvedAt'>>;
  openQuestions: Array<Pick<ReviewRecord, 'id' | 'kind' | 'question' | 'detail' | 'createdAt'>>;
  truncated: boolean;
  omitted: { facts: number; connections: number; directives: number; openQuestions: number };
}

export type EntityPageResult = EntityPage | { status: 'not_found' } | {
  status: 'ambiguous';
  candidates: Array<Pick<EntityRecord, 'id' | 'name' | 'kind'>>;
  truncated: boolean;
  omitted: { candidates: number };
};

export interface EntityLookup {
  entity: EntityRecord;
  /** Active claims. Superseded ones are available from `listClaims`. */
  claims: ClaimRecord[];
  links: LinkRecord[];
  /** Accepted directives about this entity or its claims, newest first. */
  directives?: DirectiveRecord[];
  ambiguous?: boolean;
  candidates?: Array<{
    entity: EntityRecord;
    matchType: 'id' | 'exact_name' | 'alias' | 'partial';
    score: number;
  }>;
}

export const CHANGE_KINDS = ['source', 'entity', 'claim', 'link', 'review', 'directive', 'work_item'] as const;
export type ChangeKind = typeof CHANGE_KINDS[number];

/** Immutable notification, never a job payload, source text or lease credential. */
export interface ChangeItem {
  sequence: number;
  kind: ChangeKind;
  id: string;
  changedAt: string;
  status?: string;
  extractionStatus?: SourceRecord['extractionStatus'];
  extractionVersion?: number;
}

export interface ChangesOptions {
  afterSequence?: number;
  since?: string;
  kinds?: Array<ChangeKind | 'audit'>;
  limit?: number;
  cursor?: string;
  /** Include full source, entity, and claim records alongside items. Defaults to false for numbered polling and true for legacy timestamp-only polling. */
  includeDetails?: boolean;
  why?: string;
}

export interface ChangesPage {
  items: ChangeItem[];
  headSequence: number;
  /** Last fully delivered sequence. Continue a split page with nextCursor. */
  nextSequence: number;
  sources: SourceRecord[];
  entities: EntityRecord[];
  claims: ClaimRecord[];
  auditEntries: AuditEntry[];
  totalCounts: { sources: number; entities: number; claims: number; auditEntries: number };
  hasMore: boolean;
  nextCursor?: string;
}

export type BrowseTarget = 'sources' | 'entities';

export interface BrowseOptions {
  target: BrowseTarget;
  /** Source kind or entity kind. */
  kind?: string;
  /** Source status or entity reviewState. */
  status?: string;
  /** 1 to 50, default 25. A page may hold fewer items to stay within its byte budget. */
  limit?: number;
  /** Opaque position after the last returned item. */
  cursor?: string;
  why?: string;
}

/** Listing metadata only. Never source text, previews or original bytes. Long values are shortened. */
export interface SourceBrowseItem {
  id: string;
  title: string;
  kind: SourceKind;
  status: SourceStatus;
  origin: string;
  ingestedAt: string;
  extractionStatus: ExtractionStatus;
  /** Claims not superseded that cite this source. */
  factCount: number;
}

export interface EntityBrowseItem {
  id: string;
  name: string;
  kind: string;
  aliases: string[];
  updatedAt: string;
  reviewState: EntityRecord['reviewState'];
  /** Claims not superseded that name this entity as subject or related. */
  factCount: number;
}

export interface BrowsePage {
  target: BrowseTarget;
  items: Array<SourceBrowseItem | EntityBrowseItem>;
  totalCount: number;
  hasMore: boolean;
  nextCursor?: string;
}

export interface GraphNodeDTO extends DerivedRecord {
  id: string;
  kind: string;
  name: string;
  summary: string;
  tags: string[];
  reviewState: EntityRecord['reviewState'];
  claimCount: number;
  sourceCount: number;
}

export interface GraphEdgeDTO extends DerivedRecord {
  id: string;
  from: string;
  to: string;
  relation: string;
  reason: string;
}

export interface GraphResponse {
  spaceId: SpaceId;
  nodes: GraphNodeDTO[];
  edges: GraphEdgeDTO[];
}

export interface ViewerOverviewResponse {
  space: SpaceRecord;
  counts: {
    sources: number;
    entities: number;
    claims: number;
    links: number;
    openReviews: number;
    auditEntries: number;
  };
  queue: QueueStats;
  recentAudit: AuditEntry[];
}

// ---------------------------------------------------------------------------
// 6. SpaceStore Abstraction (implemented by InMemorySpaceStore & AzureSpaceStore)
// ---------------------------------------------------------------------------

export interface AddSourceInput extends SourceTiming, WebSourceMetadata {
  spaceId: SpaceId;
  /** Defaults to the first readable line of the content. */
  title?: string;
  content: string;
  origin?: string;
  kind?: SourceKind;
  tags?: string[];
  authoredByAgent?: boolean;
  idempotencyKey?: string;
  why?: string;
  autoEnqueueExtract?: boolean;
}

export interface AddSourceResult {
  source: SourceRecord;
  workItemId?: string;
  idempotentReplay: boolean;
  auditEntryId: string;
}

export interface AddFileSourceInput extends SourceTiming, WebSourceMetadata {
  spaceId: SpaceId;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  title?: string;
  origin?: string;
  kind?: SourceKind;
  tags?: string[];
  authoredByAgent?: boolean;
  idempotencyKey?: string;
  why?: string;
  autoEnqueue?: boolean;
}

export type FileSourceMetadata = Omit<AddFileSourceInput, 'bytes'>;

/** Multipart fields may follow the file. Validate them after draining chunks, before publication. */
export interface FileUploadStream {
  spaceId: string;
  filename: string;
  mimeType: string;
  maxBytes: number;
  chunks: AsyncIterable<Uint8Array>;
  metadata(): FileSourceMetadata;
}

export interface SourceFileStream extends Omit<SourceFileDownload, 'bytes'> {
  artifact?: SourceArtifact;
  downloadStream: AsyncIterable<Uint8Array>;
}

export interface AddFileSourceResult {
  source: SourceRecord;
  workItemId?: string;
  workItemType?: 'extract_source' | 'extract_text';
  idempotentReplay: boolean;
  auditEntryId: string;
}

export interface SourceFileDownload {
  source: SourceRecord;
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
  sha256: string;
  contentDisposition: string;
}

export interface AddDirectiveInput {
  spaceId: SpaceId;
  kind: DirectiveKind;
  targetId: string;
  summary: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  why?: string;
}

export interface AddDirectiveResult {
  directive: DirectiveRecord;
  reviewId?: string;
  idempotentReplay: boolean;
  auditEntryId: string;
}

export interface AskQuestionInput {
  spaceId: SpaceId;
  /** Defaults to clarification for a new question. */
  kind?: StandaloneQuestionKind;
  question?: string;
  detail?: string;
  subjectIds?: string[];
  sourceIds?: string[];
  newSourceIds?: string[];
  waitingWorkItemIds?: string[];
  confirmNew?: boolean;
  addDetailToReviewId?: string;
  why?: string;
}

export type AskQuestionResult = { auditEntryId: string } & (
  { status: 'created' | 'detail_added'; review: ReviewRecord } |
  { status: 'matches_found'; matches: ReviewRecord[] }
);

export interface ClaimQuestionInput {
  spaceId: SpaceId;
  reviewId: string;
  leaseSeconds?: number;
  why?: string;
}

export interface ClaimQuestionResult {
  review: ReviewRecord;
  auditEntryId: string;
}

export interface SourceApprovalBatchInput {
  reviewIds: string[];
  optionId: 'approve' | 'reject';
  note?: string;
  why?: string;
}

export interface SourceApprovalBatchResult {
  succeeded: { reviewId: string; auditEntryId: string; idempotentReplay?: true }[];
  failed: { reviewId: string; error: string }[];
}

export interface ResolveReviewInput {
  spaceId: SpaceId;
  reviewId: string;
  /** Required for decisions. Questions take this, `answerText`, or both. The owner may use `dismiss` on a question.
   * Use `undo` with review_decide on a resolved, approved entity merge. */
  optionId?: string;
  /** The owner's answer to a question, saved verbatim as an accepted source. */
  answerText?: string;
  /** A comment on the decision. It is not saved as a source. */
  note?: string;
  why?: string;
}

export interface UndoEntityMergeInput {
  reviewId: string;
  why?: string;
}

export interface ListClaimsOptions {
  entityId?: string;
  reviewState?: ClaimRecord['reviewState'];
  includeSuperseded?: boolean;
}

export interface ResolveReviewResult {
  review: ReviewRecord;
  auditEntryId: string;
  /** The same answer was already saved. Nothing changed. */
  idempotentReplay?: true;
}

export interface SpaceStore {
  createSpace(principal: PrincipalContext, input: CreateSpaceInput): Promise<SpaceRecord>;
  // Spaces & ACL
  getSpace(tenantId: TenantId, spaceId: SpaceId): Promise<SpaceRecord | null>;
  listSpaces(principal: PrincipalContext): Promise<SpaceRecord[]>;
  upsertSpace(space: SpaceRecord): Promise<void>;

  // Connections. Only the owning principal's tenant-wide session may manage them.
  listConnections?(principal: PrincipalContext): Promise<McpConnectionRecord[]>;
  /** A connection may also read its own record. */
  getConnection?(principal: PrincipalContext, connectionId: string): Promise<McpConnectionRecord | null>;
  createConnection?(principal: PrincipalContext, input: CreateConnectionInput): Promise<McpConnectionRecord>;
  updateConnectionGrants?(principal: PrincipalContext, input: UpdateConnectionGrantsInput): Promise<McpConnectionRecord>;
  revokeConnection?(principal: PrincipalContext, connectionId: string, why?: string): Promise<McpConnectionRecord>;

  // Sources
  addSource(principal: PrincipalContext, input: AddSourceInput): Promise<AddSourceResult>;
  addFileSourceStream?(principal: PrincipalContext, input: FileUploadStream): Promise<AddFileSourceResult>;
  checkArtifactUpload?(principal: PrincipalContext, spaceId: string, grant: ArtifactGrant, why?: string): Promise<void>;
  uploadArtifact?(principal: PrincipalContext, grant: ArtifactGrant, input: FileUploadStream): Promise<{ artifactId: string }>;
  getSourceFileStream?(principal: PrincipalContext, spaceId: SpaceId, sourceId: string, why?: string, artifactId?: string): Promise<SourceFileStream | null>;
  addFileSource?(principal: PrincipalContext, input: AddFileSourceInput): Promise<AddFileSourceResult>;
  getSourceFile?(principal: PrincipalContext, spaceId: SpaceId, sourceId: string, why?: string): Promise<SourceFileDownload | null>;
  listSources(principal: PrincipalContext, spaceId: SpaceId): Promise<{ sources: SourceRecord[] }>;
  getSource(principal: PrincipalContext, spaceId: SpaceId, sourceId: string): Promise<{ source: SourceRecord; rawContent: string } | null>;
  getSourcePassage(
    principal: PrincipalContext,
    spaceId: SpaceId,
    sourceId: string,
    queryOrOffset: PassageOptions,
    why?: string,
  ): Promise<WebSourceMetadata & Pick<SourceRecord, 'sourceDescriptions' | 'artifacts'> & {
    sourceId: string; title: string; passage: string; matched: boolean;
  } | null>;

  // Entities, Claims, Links, Search & Citations
  search(principal: PrincipalContext, spaceId: SpaceId, query: string, opts?: SearchOptions): Promise<SearchResponse>;
  evidence(principal: PrincipalContext, spaceId: SpaceId, query: string, opts?: { limit?: number; why?: string }): Promise<EvidenceBundle>;
  getEntityPage(principal: PrincipalContext, spaceId: SpaceId, options: EntityPageOptions): Promise<EntityPageResult>;
  getEntity(principal: PrincipalContext, spaceId: SpaceId, entityIdOrName: string, why?: string): Promise<EntityLookup | null>;
  listEntities(principal: PrincipalContext, spaceId: SpaceId): Promise<{ entities: EntityRecord[] }>;
  /** Omits superseded claims unless `includeSuperseded` is set or `reviewState` asks for them. */
  listClaims(principal: PrincipalContext, spaceId: SpaceId, opts?: ListClaimsOptions): Promise<{ claims: ClaimRecord[] }>;
  /** Reads one record by ID, including a superseded one and what replaced it. */
  getClaim?(principal: PrincipalContext, spaceId: SpaceId, claimId: string, why?: string): Promise<ClaimRecord | null>;
  getLink?(principal: PrincipalContext, spaceId: SpaceId, linkId: string, why?: string): Promise<LinkRecord | null>;
  getConnections(principal: PrincipalContext, spaceId: SpaceId, entityId: string, why?: string): Promise<{ incoming: LinkRecord[]; outgoing: LinkRecord[] }>;
  getGraph(principal: PrincipalContext, spaceId: SpaceId): Promise<GraphResponse>;
  /** Oldest first by creation time then ID, so a walk neither repeats nor skips records. */
  browseSpace(principal: PrincipalContext, spaceId: SpaceId, options: BrowseOptions): Promise<BrowsePage>;
  listChanges(principal: PrincipalContext, spaceId: SpaceId, since?: string | ChangesOptions, options?: string | ChangesOptions): Promise<ChangesPage>;
  checkCitations(principal: PrincipalContext, spaceId: SpaceId, citations: CitationRef[], why?: string): Promise<CitationCheckResult[]>;

  // Directives & Reviews
  addDirective(principal: PrincipalContext, input: AddDirectiveInput): Promise<AddDirectiveResult>;
  listReviews(principal: PrincipalContext, spaceId: SpaceId, status?: ReviewRecord['status']): Promise<ReviewRecord[]>;
  askQuestion(principal: PrincipalContext, input: AskQuestionInput): Promise<AskQuestionResult>;
  claimQuestion(principal: PrincipalContext, input: ClaimQuestionInput): Promise<ClaimQuestionResult>;
  resolveSourceApprovalBatch(principal: PrincipalContext, spaceId: SpaceId, input: SourceApprovalBatchInput): Promise<SourceApprovalBatchResult>;
  resolveReview(principal: PrincipalContext, input: ResolveReviewInput): Promise<ResolveReviewResult>;
  undoEntityMerge(principal: PrincipalContext, spaceId: string, input: UndoEntityMergeInput): Promise<ResolveReviewResult>;

  // Generation administration
  listGenerations(principal: PrincipalContext, spaceId: SpaceId): Promise<GenerationList>;
  startRebuildGeneration(principal: PrincipalContext, input: StartRebuildInput):
    Promise<{ generation: GraphGeneration; enqueuedWorkIds: string[]; auditEntryId: string }>;
  compareGenerations(principal: PrincipalContext, input: CompareGenerationsInput): Promise<GenerationComparison>;
  switchGeneration(principal: PrincipalContext, input: SwitchGenerationInput):
    Promise<GenerationList & { auditEntryId: string }>;

  // Transactional Work Queue
  enqueueWork(principal: PrincipalContext, input: EnqueueWorkInput): Promise<EnqueueWorkResult>;
  claimWork(principal: PrincipalContext, input: ClaimWorkInput): Promise<ClaimWorkResult | null>;
  heartbeatWork(principal: PrincipalContext, input: HeartbeatWorkInput): Promise<WorkItem>;
  undoWorkCommit(principal: PrincipalContext, spaceId: SpaceId, input: UndoWorkCommitInput): Promise<UndoWorkCommitResult>;
  commitWork(principal: PrincipalContext, input: CommitPreviewInput): Promise<CommitPreview>;
  commitWork(principal: PrincipalContext, input: CommitWorkInput): Promise<CommitWorkResult>;
  failWork(principal: PrincipalContext, input: FailWorkInput): Promise<{ workItem: WorkItem; deadLettered: boolean; auditEntryId: string }>;
  requeueDeadLetter(principal: PrincipalContext, spaceId: SpaceId, workItemId: string, why?: string): Promise<RequeueWorkResult>;
  listWorkItems(principal: PrincipalContext, spaceId: SpaceId, status?: WorkItemStatus): Promise<WorkItem[]>;
  getQueueStats(principal: PrincipalContext, spaceId: SpaceId): Promise<QueueStats>;

  // Mandatory Append-Only Audit Trail
  appendAudit(entry: Omit<AuditEntry, 'id' | 'sequence' | 'ts'> & { ts?: string }): Promise<AuditEntry>;
  queryAudit(principal: PrincipalContext, filter: AuditQueryFilter): Promise<AuditQueryResult>;

  // Overview
  getOverview(principal: PrincipalContext, spaceId: SpaceId): Promise<ViewerOverviewResponse>;
}
