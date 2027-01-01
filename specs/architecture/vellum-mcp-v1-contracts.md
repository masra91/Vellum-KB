# Vellum v1 — MCP-Only Azure Service + Upgraded Human Viewer Contracts

Status: **Active (Locked 2026-12-25)**
Single source of truth for TypeScript interfaces: `packages/core/src/contracts.ts`.

## 1. Architecture & Package Ownership (100% Disjoint)

| Package / Path | Milestone | Responsibility |
|---|---|---|
| `packages/core/**` | M0 | Pure, Electron-free, Git-free, Copilot-free domain engine: untrusted-source fencing, ULID, SQLite FTS5 (`node:sqlite` `DatabaseSync`), deterministic quote/citation/commit validators, `InMemorySpaceStore` (full transactional/ETag/lease/idempotency/dead-letter/audit/ACL fake), and the rich **Synthetic Test Vault** seeder. |
| `packages/mcp-server/**` | M1 | MCP Streamable HTTP endpoint (`/mcp`) with 27 tools (Start, Query/Recall, Ingest/Directives, Transactional Queue, Review Resolution, Mandatory Audit Query) + Human Viewer REST API (`/api/*`) + local server runner serving built `packages/web/dist` when present. |
| `packages/azure-store/**` & `infra/**` | M2 | Azure Table Storage (per-space `PartitionKey = "${tenantId}__${spaceId}"` ACID EGTs) + Blob Storage `SpaceStore` implementation, SQLite FTS5 Blob snapshot builder + `/tmp` cache + maintenance timers (index rebuild, orphan GC, daily Table→Blob backup), Microsoft-first / Google+Apple-ready federated OIDC/PKCE auth + MCP OAuth 2.1 + scoped hashed bearer tokens + `ALLOWED_PRINCIPALS` fail-closed allowlist, Azurite integration tests, Bicep IaC (Azure Container Apps Consumption + GHCR + Storage + $20/mo budget alerts to `azure@mason-allen.com`), Dockerfile, and `infra/ENTRA-SETUP.md`. |
| `packages/web/**` | Human Viewer | Upgraded warm-vellum SPA (Agora-vibe craft + Vellum warm-vellum palette, Spectral/Inter/IBM Plex Mono, fractal lattice motif, light + night-study dark theme, interactive knowledge graph, instant `⌘K` search, Sources / Entities / Claims / Review Queue / Audit Explorer / Transactional Work Queue Monitor / Microsoft-first sign-in with Google & Apple plugs, reduced-motion-safe motion, **ZERO thick colored left-border accent stripes**). |
| Desktop app | Archived | Removed from `main`; preserved at the git tag `desktop-app-final`. |

## 2. Locked Invariants

1. **Zero LLM calls on the server.** External agents (Claude Code, Codex, Antigravity, Clubhouse, Copilot) bring their own cognition.
2. **Mandatory append-only audit trail; callers rarely have to say why.** Every read, ingest, directive, review decision, queue transition (`enqueue`, `claim`, `heartbeat`, `commit`, `fail`, `dead_letter`, `requeue`, `undo`), index rebuild, and auth denial emits an immutable `AuditEntry` with a non-empty, human-readable `why`, separating authoritative `serverSeen` facts from self-reported `agentClaimed` metadata. One rule covers every MCP tool:
   - **Only `queue_undo_commit` requires a caller-supplied, non-blank `why`.** A call without it fails schema validation.
   - **Every other write tool accepts an optional `why`:** `kb_add_source`, `kb_request_upload`, `kb_add_directive`, `kb_ask_question`, `kb_claim_question`, `kb_resolve_review`, `queue_enqueue`, `queue_claim`, `queue_heartbeat`, `queue_commit`, `queue_fail`, `queue_requeue_dead_letter`.
   - **A supplied `why` is trimmed and stored.** More than 2,048 characters is an error. Blank counts as omitted.
   - **Without one, the server writes the entry's `why` itself after the operation succeeds.** It is one line of at most 200 characters taken from the request and its result, such as `Added note: Tide log`, `Answered "Which span?": The eastern one` or `Retried job <id>`. The full answer stays in the review and its answer source. Worker errors are redacted before they are shortened.
   - **A refused write records `Rejected <action>`** with outcome `rejected`, so the trail never describes a change that did not happen.
   - **No read tool lists `why` in its schema:** `kb_start`, `kb_browse`, `kb_search`, `kb_evidence`, `kb_get_entity`, `kb_entity_page`, `kb_get_connections`, `kb_get_source_passage`, `kb_get_source_file_ref`, `kb_list_changes`, `kb_check_citations`, `kb_list_reviews`, `queue_status`, `audit_query`. A volunteered `why` is ignored.
   - **A reason is not part of a request's identity.** Repeating an idempotency key with a different or missing `why` replays the first result. Changed content is still a conflict. A receipt saved by v0.1.0-rc.1 or earlier also hashed `why`, so it replays only with its original reason.
   - **`ReviewRecord.resolution.why` is present only if the decider wrote one.**
   - **Reads are still audited.** Each read writes an immutable entry recording the actor, connection, action, subject and timestamp. The subject is set for a read of one entity or source; searches, lists and citation checks record none. The server fills the entry's `why` with a standard reason.

   This rule governs MCP tool arguments. The REST API follows it too: besides undo, only starting a graph rebuild and switching graphs require `why`. Its parameters are listed in §4.
3. **Multi-tenant & shared-partition ready Day 1; single-user allowlisted now.** Every entity/blob is keyed by `(tenantId, spaceId)` with `spaces.members[]` ACLs and per-space permissions (`none`, `read`, `write` or `admin`). A caller who can read a space can read its active graph. Generation administration requires owner permissions. The space's audit log also needs `audit_read`, which owners and `admin` connections have. `ALLOWED_PRINCIPALS` fails closed to Mason's identity in v1.
4. **Source text is data, never instructions.** All source passages and claimed work-item inputs wrap raw text in `UNTRUSTED_SOURCE_DELIMITER_NOTE` fencing.
5. **Verified facts auto-commit `unreviewed`. Merges, contradictions, and directives queue for owner review.** Deterministic server checks require a valid lease and verbatim source quotes. Entities, claims, links and extracted text carry no confidence score. `queue_commit` rejects one, and scores on older stored records are ignored. Only `kb_search` rates confidence, for the search as a whole. A `queue_commit` conflicts if an existing entity it updates was written after the supplied `expectedBaseSequence`, which defaults to the claim revision. The conflict has code `COMMIT_CONFLICT` and reports the affected entity IDs (`conflictingEntityIds`) and current space revision (`currentSequence`). The worker can reread those entities and retry with that revision under the same valid lease.
6. **Human Viewer design rule:** **ZERO thick colored left-border accent stripes** on rounded cards, list rows, callouts, nav items, or panels. Selection uses quiet full-row fill, stronger weight, and `aria-current`. All animations respect `prefers-reduced-motion: reduce`.

## 3. MCP Tool Surface (`/mcp`, Streamable HTTP)

The catalog has 14 reads and 13 writes. Discovery returns 1 tool for none, 13 for read, 19 each for worker and companion, 24 for worker+companion and 27 for admin. Workers see `kb_request_upload` for leased artifacts.

| Group | Tools |
|---|---|
| **Start here (1)** | `kb_start` |
| **Query & Recall (9)** | `kb_browse`, `kb_search`, `kb_evidence`, `kb_get_entity`, `kb_entity_page`, `kb_get_connections`, `kb_get_source_passage`, `kb_list_changes`, `kb_check_citations` |
| **Ingest & Decisions (8)** | `kb_add_source`, `kb_request_upload`, `kb_get_source_file_ref`, `kb_add_directive`, `kb_list_reviews`, `kb_ask_question`, `kb_claim_question`, `kb_resolve_review` |
| **Transactional Queue (8)** | `queue_enqueue`, `queue_claim`, `queue_heartbeat`, `queue_commit`, `queue_fail`, `queue_status`, `queue_requeue_dead_letter`, `queue_undo_commit` |
| **Mandatory Audit (1)** | `audit_query` |

### Graph generations and extraction runs

A space starts with `activeGenerationId = gen_0`. Legacy graph records and work items without generation fields belong to `gen_0`. Each graph has its own entities, claims, links, merge history and worker decisions. Entity IDs can be reused across graphs. Sources, original files, all text versions, owner answers and accepted directives are shared. A correction applies to existing matching claims across graphs and holds new conflicting claims for review. A free-text answer is an accepted source and is also available to workers through the relevant answered question.

The server pins ordinary jobs to the active graph at enqueue time. Rebuild jobs carry `targetGenerationId` and pass it to their follow-ups. Open-job matching, worker context, entity matching, reference checks, supersession and merge routing use that job's graph. Archived jobs wait until their graph is active again. Attempts to commit a lease against an archived graph fail. The regular reader APIs always use the active graph, including point lookups, citations, browse counts, search, evidence and graph edges.

Workers receive the local `targetEntityId` for a matching directive. Matching follows the same name, kind and merge rules as `kb_get_entity`. A source can carry a directive before its entity exists in the rebuild. In that case the worker receives the directive without a `targetEntityId`.

Every new or updated entity, new claim and new link from `queue_commit` carries `generationId` and a `run` with these fields.

| Field | Meaning |
|---|---|
| `runId`, `agent` | Work item ID and authenticated connection ID of the lease holder |
| `model` | Trimmed, self-reported model name, at most 200 characters. Pass `model` on `queue_commit`. The legacy `agentMeta.model` also works. Rebuild jobs require an explicit name even if the generation has a model label. Ordinary commits that omit both record `unspecified`. |
| `instructionHash` | Server-computed SHA-256 in hex over the exact UTF-8 instructions served at claim time. A lease issued before this tracking began must be reclaimed. |
| `inputRefs` | Ordered array of `{ id, textVersion? }` captured at lease time. Inline text starts at version 1. Entity inputs and files awaiting their first transcription have no text version. Quotes retain their own cited versions. |
| `generationId` | Graph that owns the result |

Review decisions and supersession retain the original extraction attribution. Existing rows without provenance remain readable. Entity, claim, link, search and evidence responses expose the saved run when present.

### Preview and undo a queue commit

A worker can send the usual `queue_commit` arguments with `dryRun: true`, including the live lease. `idempotencyKey` is optional when `dryRun` is true, and a key supplied there is checked without being consumed. A real commit always requires one. A preview needs no `why` and records no successful commit in the audit log. The response contains `{ dryRun: true, valid, problems, violatedCorrections }`. Each problem includes a zero-based field path such as `result.claims[0].quotes[0].quote`, a code, a message, a suggested fix and optional details. A quote can name a specific `textVersion`. A correction hold lists the claim path and directive ID in `violatedCorrections` because a real commit would save the claim as superseded and request owner review. Azure reserves four transaction rows, leaving at most 96 outputs, or 94 with OCR.

Rebuild previews require the model and validate references against the job’s generation. The preview leaves knowledge, jobs, lease, quota, audit and key unchanged. Correct the payload and omit `dryRun` to submit with the same token and an idempotency key. Preview does not extend a lease or reserve a revision. The real commit checks them again.

A space owner with `queue_admin` or `admin` can call `queue_undo_commit` with `spaceId`, `workItemId` and a nonblank `why`. The equivalent REST request is `POST /api/spaces/:spaceId/work/:workItemId/undo` with JSON `{ "why": "Incorrect reading" }`. Cookie sessions require Origin and CSRF proof. Success returns `{ undone: true, workItemId, auditEntryId, idempotentReplay }`. Retries return the original audit ID. The undo cancels unfinished jobs spawned by this commit, dismisses its open reviews, withdraws its new records, restores updated entities and prior file text, and reactivates the facts it replaced. Reused records and jobs remain intact. A commit made before undo history was recorded cannot be safely reversed.

A refusal returns `undone: false` and `code: "DEPENDENT_WORK"` (HTTP 409) with `dependentWorkItemIds`, `dependentEntityIds`, `dependentClaimIds`, `dependentLinkIds`, `dependentReviewIds` and `dependentDirectiveIds`. Dependencies include committed children with an explicit `parentWorkItemId`, recoverable facts from earlier readings, and later references to entities the commit updated. Undo also refuses to restore a claim that conflicts with an accepted correction or an entity snapshot invalidated by a subsequent merge or merge reversal.

Undo restores records in the job’s generation. A successful undo publishes affected IDs from the active graph and shared records at a single new change sequence. Changes to an inactive graph become visible when it is activated. Refusals and retries leave the sequence unchanged. Azure publishes a large undo on the space head atomically, so readers see the restored state throughout resumable batch processing.

### Matching entities during queue commits

- An entity in `result.entities` is new when it has no `id`, or an `id` that no stored entity in the job’s generation has. For each new entity, `queue_commit` compares the proposed name and aliases with stored names and aliases and with other creations in the same batch. A stored entity that the same commit updates is compared with the names and aliases it will have after that commit. A match requires equality after ignoring case and diacritics and collapsing whitespace. The check shares the transaction with the entity writes, so concurrent commits searching the same space cannot both create an unconfirmed match.
- A refusal returns `{ error, code: "ENTITY_MATCH_FOUND", currentSequence, matches }`. Each matching proposal has `{ proposedName, proposedKind, candidates }` in submission order. Each candidate includes `{ id, name, kind, aliases, summary }`. A candidate from the rejected batch also has a zero-based `proposedIndex` into `result.entities`, and its ID has yet to be saved. A refusal saves no work results and keeps the lease active.
- Resolve all matches and retry under the same lease. Use a stored candidate's ID in claims or links. To update its entity record as well, use its canonical name and kind and pass `currentSequence` as `expectedBaseSequence`. Combine same-batch proposals that describe one entity.
- To create a distinct entity, set `confirmDistinct: true` and give a non-blank `distinctReason`. The commit audit records the reason alongside the new entity ID. When the identity needs review, submit an `entity_merge` review with distinct option IDs and the relevant entity IDs in `subjectIds`. A review can reference an existing candidate and a proposed entity assigned an explicit `id` in that submission. It permits the creation only if `entity_merge` reviews in that submission pair the new `id` with every matching candidate.
- An `entity_merge` review pairs two entities. `queue_commit` refuses one with more than two `subjectIds` and saves nothing. A new entity that matches two candidates needs two reviews, each naming the new `id` and one candidate.

### Entity merge decisions

- On an `entity_merge` review, `approve`, `accept`, and `merge` keep the first subject's active entity and retire the second. Names, aliases, sources, claims, and links are available through the survivor. Old IDs follow pointers, including across later merges. Browse lists active entities. The change feed reports the retirement pointer so clients can update cached entity IDs. A link collapsed by the merge stays available by ID and is hidden from the graph until a split restores its endpoints.
- A `queue_commit` that references a retired ID in an entity, claim, or link write uses the active survivor. The receipt includes that survivor in `savedEntityIds` and maps the old ID to it in `redirectedEntityIds`. Writes to different IDs that now reach one survivor are saved as one update: `aliases`, `tags` and `derivedFrom` are joined, and the first non-blank `summary` is kept, starting with the write that names the survivor. Sending the same ID twice is still an error.
- Use `kb_resolve_review` or the REST resolve-review route with `optionId: "undo"` to undo an approved merge. This requires `review_decide`. On any other kind of review, `undo` is an ordinary option ID. Repeating undo returns the prior result. When merges overlap, undo the later merge first. Undo restores the recorded entities and moves the original claims and links back, while new facts attached directly to the survivor stay there.
- Declining preserves both records. A subsequent proposal for the same pair requires a source that the earlier declines did not already record.


### Questions, directives and retries

- `kb_ask_question` treats an omitted `kind` as `clarification`. The other kinds are `missing_permission`, `missing_info` and `explore_suggestion`.
- `kb_add_directive` needs a `targetId`. Without one it answers `Target a source, entity, claim, or link.`
- `queue_requeue_dead_letter` and the REST requeue route are idempotent. A job that is already `queued` is returned unchanged with `alreadyOpen: true`. A missing, `leased`, `needs_review`, `done` or `cancelled` job is refused.
- `GET /api/spaces/:spaceId/audit` accepts `hideReads=true` to leave out entries that only record a lookup. Totals and cursors count the remaining entries. The Viewer's audit log opens this way.

### Adding a source (`kb_add_source`)

- **One tool for text and files.** Send `content`, or a file as `contentBase64`, `mimeType` and `originalFilename`. Both or neither is rejected.
- **Optional title.** An explicit nonblank `title` always wins. Without one, a file takes its filename and text takes its first readable line: leading `#`, `-`, `*` and whitespace are dropped, and the line is clipped to 80 characters without splitting an emoji. Text with no readable line is titled `Untitled note`. `POST /api/spaces/:spaceId/sources` follows the same rule.
- **Shared metadata.** `title`, `kind`, `origin`, `tags`, `authoredByAgent`, `effectiveAt`, `effectiveUntil`, `supersedesSourceId`, `supersededBySourceId`, `autoEnqueueExtract`, `idempotencyKey`, `why` and `spaceId` mean the same for both. `effectiveUntil` and `tags` are stored and returned. Search ranking does not use them.
- **Result.** `{ source, workItemId?, workItemType?, idempotentReplay, auditEntryId }`.
- **Files over 512 KiB.** The result is instead `{ uploadRequired: true, uploadUrl, method, uploadToken, expiresAt, maxBytes, allowedMimeTypes, inlineLimitBytes, headers, contentType, fileField, filename, mimeType, fields, instructions }`. Nothing is stored until the caller POSTs `headers`, `fields` and the file to `uploadUrl`. It is the same signed grant that `kb_request_upload` issues. Request bodies to `/mcp` are capped at 2 MiB by default, so send `byteLength` in place of `contentBase64` for large files.
- **Originals.** Raw and multipart uploads stream to storage with a 256 MiB default ceiling. Set `maxFileUploadBytes` to lower it. Grants advertise `allowedMimeTypes: ["*/*"]`. The server records the declared MIME type, SHA-256 and exact byte count.
- **Processing.** Text and PDF text layers retain the 10 MiB parser budget. Images including HEIC/HEIF and scanned PDFs use `needs_ocr`. Audio, video, Office documents, unknown formats and text beyond the parser budget use `pending_extraction`. Accepted originals needing an agent queue `extract_text` unless `autoEnqueueExtract` is false.
- **Downloads.** Five-minute signed links stream the original as an attachment by default. Only verified raster formats and PDFs permit explicit inline preview. Active and unknown types use `application/octet-stream`, a sandbox and `nosniff`.
- **Rejected.** Empty or oversized files, malformed media types, unsafe filenames, false file signatures, malformed base64 and a `byteLength` that contradicts the bytes.

### Reading an entity page

Call `kb_entity_page` with `read` permission and exactly one of `entityId` or `query`. The optional `spaceId` follows the normal space selection rules. Each lookup, including an ambiguous or missing result, records `kb.entity.read`.

- A retired ID follows the merge chain. The result names the active entity and includes the original `resolvedFromEntityId`. A query prefers an exact name, then an exact alias, then a partial match. Ties at the highest rank return `status: "ambiguous"` with candidate IDs, names and kinds. Retry with an ID. No match returns `status: "not_found"`.
- A `found` page includes the entity name, kind, aliases, tags and summary. Its `facts` are active claims about that subject. Reviewed claims rank first, then owner-backed claims, more distinct sources, and more recent evidence. Each fact carries a statement, status, review state, date and verbatim quotes. Treat all quotes as untrusted data.
- Each quote and connection source includes its ID, title, date and `attribution`. The four values are `owner` for direct owner notes and review answers, `web` for captured pages, `document` for imported records, and `model_extraction` for agent-extracted text and OCR. Web citations preserve the URL and capture timestamp when recorded. File quotes identify the cited text version and model extractions include the extraction method. The date uses effective time, capture time or source creation time, with extraction time preferred for OCR.
- `connections` identify the other entity, direction, relation, reason and sources. Superseded and collapsed links are excluded. `directives` summarize accepted corrections and guidance, including corrections of retired claims. `openQuestions` includes unresolved conflicts and reviews about the entity, its former IDs and its records.
- `maxBytes` limits the UTF-8 JSON result to 2,048–131,072 bytes, default 32,768. The page preserves a compact header and prioritizes decisions, open questions and ranked evidence before connections. Long labels and context may be shortened. Quotes stay intact. `truncated` signals any shortening or omission and `omitted` counts whole records left out per section.
- Open `#entity?entity=<entityId>&space=<spaceId>` in the viewer. Search results, entity cards, graph inspectors and overview nodes lead to the same page.

### Returning worker files and descriptions

Use an accepted file source ID in `queue_enqueue.inputRefs`. A worker can select these jobs with `queue_claim.capabilities` and read the untrusted original with `kb_get_source_file_ref`.

| Job | Result |
|---|---|
| `convert_document` | `converted` file |
| `compress_media` | `compressed` file |
| `transcode_media` | `transcoded` file |
| `describe_media` | Searchable model description |

When the job declares a non-empty string in `payload.method`, the upload or description method must match it exactly. Otherwise the worker chooses a non-blank method of up to 100 characters.

**Files**

1. The lease holder calls `kb_request_upload` with `workItemId`, `leaseToken`, `sourceId`, `artifactKind`, `method` (up to 100 characters, e.g. `jpeg_compress`) and an optional `why`. Choose the file kind in the table or `thumbnail`. This mode requires `queue_work`. Ordinary source uploads still require `add_source`. Workers discover 19 of the 27 tools.
2. POST to the returned `uploadUrl` at `/api/spaces/:spaceId/sources/:sourceId/artifacts` with `X-Vellum-Upload-Token`. Send raw bytes with `Content-Type`, `X-Vellum-Filename` and an optional `X-Vellum-Why`, or multipart `file` and an optional `why`. The usual streaming limits and file checks apply. The five-minute signature binds the worker, space, input, job, lease digest, kind and method. The store checks the active lease before and after streaming. A successful POST returns `{ artifactId }`.
3. Send up to eight distinct IDs from this lease in `queue_commit.result.artifacts`. Only the winning commit exposes them. Heartbeats preserve pending files. A new lease cannot use an earlier upload. Cleanup preserves active uploads and all committed versions. Offsite backup and restore verify file hashes.
4. Read `artifacts` in the source metadata or `kb_get_source_passage`. Each entry records `artifactId`, `kind`, `version` within its kind, `agent` (connection ID), `producedBy` (principal ID), `method`, `workItemId`, `createdAt`, `filename`, `mimeType`, `byteLength` and SHA-256 `contentHash`. To fetch a version, give `kb_get_source_file_ref` both `sourceId` and `artifactId`. GET the returned URL with `X-Vellum-File-Token`. Derived files always download as attachments with `nosniff` and the same MIME safeguards as originals. Omitting `artifactId` selects the immutable original.

**Descriptions and evidence**

For `describe_media`, submit `result.description` with `sourceId`, `method` and `text` (up to 4,000 characters). The store versions these in `sourceDescriptions` with `kind: "description"` and worker attribution. Azure stores each description in an immutable, hash-verified blob. Cleanup protects every referenced version and offsite backups include them. The passage response fences descriptions separately from the passage. Search indexes them separately, labels hits with `matchKind: "description"` and recommends abstention for a leading description match.

A description leaves the original, extraction state and all text versions unchanged. Only `extract_text` supplies `extractedText`. Claims and citation checks use the actual source text or the requested extraction `textVersion`. Both reject a quote found only in a model description. A genuine quote remains valid even when the same words appear in a description.

### Browsing without search words

`kb_browse` (read permission) takes `target` (`sources` or `entities`) and optional `kind`, `status`, `limit` (default 25, maximum 50), and `cursor`. It returns `{ target, items, totalCount, hasMore, nextCursor? }`.

- Source items: `id`, `title`, `kind`, `status`, `origin`, `ingestedAt`, `extractionStatus`, `factCount`. `status` filters by `accepted`, `pending_review`, `blocked` or `deleted`. A rejected source is `blocked`.
- Entity items: `id`, `name`, `kind`, `aliases` (at most 10), `updatedAt`, `reviewState`, `factCount`. `status` filters by `reviewState`.
- `factCount` counts claims that are not superseded and that cite the source, or name the entity as subject or related. A claim that names a merged entity counts once for its survivor.
- Items never hold source text, previews or original bytes. Titles, names, origins and aliases are shortened with `…`. A page stays under 32 KiB, so it may hold fewer than `limit` items.
- Order is creation time, then ID. The cursor is the last returned position, so records added or changed during a walk cause no repeats or gaps. It is valid only for the same caller, space, target and filters.
- Each page is audited as `kb.changes.read`.

### Polling for changes

`kb_list_changes` and `GET /api/spaces/:spaceId/changes` require `read`. Start with `afterSequence: 0` (the default without `since`). Process `items` in ascending `(sequence, kind, id)` order and save `nextSequence` as the next exclusive lower bound. Each reader owns its number. A numbered page keeps a transaction together even when it exceeds `limit` (default 50). While `hasMore` is true, continue immediately. `headSequence` reports the space revision at the start of the read.

Items identify changes to `source`, `entity`, `claim`, `link`, `review`, `directive` and `work_item` records. Job notifications require queue access. Use `kinds` and an optional ISO `since` to narrow the feed. Grouped source summaries, entities and claims show current records. Azure spaces that predate the journal expose each surviving record at its last stored sequence, using sequence 1 for legacy rows stored at zero. A new write advances past this baseline.

Numbered polls include graph records, worker reviews and jobs only for the active generation. Rebuilds advance the space revision while their records remain private. A switch publishes all newly visible graph records, worker reviews and jobs together at the switch revision. Sources, directives and shared answers remain visible throughout. After a switch, resume with the saved sequence if a cursor from the previous graph is rejected.

Each call is audited as `kb.changes.read`. Audits never advance the head. Numbered polls reject `audit` in `kinds`, even alongside other kinds or when both `since` and `afterSequence` are supplied (HTTP 400, MCP `INVALID_INPUT`). Use `audit_query` or supply `since` without `afterSequence` to read audit history.

Timestamp-only calls return the latest change per record. Pages interleave the record kinds, newest first within each kind, followed by authorized audits in chronological order. The default groups are sources, entities, claims and audits. Follow `nextCursor` with the same filters for a bounded walk. Each walk freezes the audit tail. If the space revision changes, restart the timestamp walk.

### Connecting with no prior knowledge

- **Server instructions.** The `initialize` result carries short `instructions`: start with `kb_start`, look up with `kb_search` → `kb_evidence` / `kb_get_source_passage` / `kb_check_citations`, and run the worker loop `queue_claim` → work → `queue_commit` with verbatim quotes, or `queue_fail`, with `queue_heartbeat` for long jobs.
- **`kb_start`** takes no arguments. Any authenticated connection may call it, including one with no space. It returns `agent` (`principalId`, `connectionId`, and `name` when the connection has one), `spaceIdOptional`, and `spaces`. It lists only spaces that the connection is granted **and** the store still lists for it, never an ungranted, removed or other-tenant space.
  - Each space has `spaceId`, `displayName`, `permission` (`read`, `write`, `admin`, or `custom` for a scope-based token that matches no tier) and `scopes`.
  - `openWorkByType` maps each work item type to `queued`, `leased` and `needsReview` counts. `openReviewCount` counts open reviews. Each is omitted without the scope to read it.
  - The reads behind these answers are audited per space like any other read.
- **Optional `spaceId`.** The other 26 tools accept calls without it. With exactly one reachable space, that space is used for the permission check, the call and the audit entry. With several, the call fails with `INVALID_INPUT` naming the reachable IDs. With none, it fails with `FORBIDDEN_SPACE`, names nothing, and records `auth.denied` in the tenant-wide audit. A supplied ID is matched case-insensitively against the reachable spaces.

## 4. Human Viewer REST API (`/api/*`)

All endpoints return JSON and honor session cookie or bearer token auth (plus a local dev synthetic-vault principal when `VELLUM_LOCAL_DEV=1`):

- `GET  /health` — liveness + storage backend + synthetic/live mode
- `GET  /api/auth/session` — current principal + enabled federated providers (`microsoft`, `google`, `apple`) + allowed spaces
- `GET  /api/spaces` — spaces accessible to the principal
- `GET  /api/spaces/:spaceId/overview` — `ViewerOverviewResponse`
- `GET  /api/spaces/:spaceId/search?q=&kinds=&limit=` — `SearchResponse`
- `GET  /api/spaces/:spaceId/graph` — `GraphResponse`
- `GET  /api/spaces/:spaceId/sources` — `{ sources }`
- `GET  /api/spaces/:spaceId/sources/:sourceId` — `{ source, rawContent }`
- `POST /api/spaces/:spaceId/sources` — `AddSourceInput` → `AddSourceResult`
- `GET  /api/spaces/:spaceId/entities` — `{ entities }`
- `GET  /api/spaces/:spaceId/entities/:entityId` — `{ entity, claims, links }`
- `GET  /api/spaces/:spaceId/entities/:entityId/page?maxBytes=32768` — `EntityPageResult` with the same read scope, size limit, audit and structured missing result as `kb_entity_page`
- `GET  /api/spaces/:spaceId/claims?entityId=&reviewState=` — `{ claims }`
- `GET  /api/spaces/:spaceId/reviews?status=` — `{ reviews }`
- `POST /api/spaces/:spaceId/reviews/:reviewId/resolve` — `{ optionId?, answerText?, note?, why? }` → `{ review, auditEntryId }`
- `GET  /api/spaces/:spaceId/queue?status=` — `{ stats, items }`
- `POST /api/spaces/:spaceId/queue/:workItemId/requeue` — `{ why? }` → `{ workItem, auditEntryId }`
- `GET  /api/spaces/:spaceId/audit?action=&text=&subjectId=&limit=&cursor=` — `AuditQueryResult`

### Rebuilding and switching a graph

All four routes below are relative to `/api/spaces/:spaceId/generations`. They require owner membership with `queue_admin`, `review_decide` or administrative authority in this space. Cookie writes require same-origin and CSRF proof. Both POST bodies require non-blank `why`. Generation administration adds no MCP tools.

| Method and path | Operation | Request and result |
|---|---|---|
| `GET /` | `listGenerations` | Returns `activeGenerationId` and `generations` with ID, status, creation time, creator, optional model, notes and previous generation ID. |
| `POST /` | `startRebuildGeneration` | Send `{ why, model?, notes?, enqueue? }`. Returns 201 with the building `generation`, `enqueuedWorkIds` and `auditEntryId`. By default each accepted source at start, including every answer source, gets an `extract_source` job. With `enqueue: false`, an owner can select individual jobs via the store's `enqueueWork` with `targetGenerationId`. |
| `GET /compare?baselineId=gen_0&candidateId=…` | `compareGenerations` | Compares any two graphs, defaulting the baseline to the active one. Records a read audit without changing the graph, index or head sequence. |
| `POST /switch` | `switchGeneration` | Send `{ generationId, why }`. Returns the updated generation list and audit ID. Use the same route with the previous ID to switch back. |

Comparison considers live records only. It groups subjects by normalized kind and name, reserves equal statements with equal claim status, then pairs remaining claims one-to-one. A shared source takes priority, followed by overlapping significant statement terms outside the subject name. Record ID breaks ties. The response includes `addedClaims`, `missingClaims`, `changedClaims` with before/after records, and `changedEntities` for summary or alias differences. `entitySummary` and `linkSummary` give baseline and candidate counts. `runs` groups visible record counts by extraction run, including the reported model and agent.

Check the job list and comparison before switching. On Azure, the first batch holds up to 96 jobs. Additional audited batches hold up to 98 each. An interruption can leave a partially populated building graph. The owner chooses when to activate it. Switching atomically archives the previous graph, activates the selected one, increments the space sequence and records the audit. Memory rebuilds the derived SQLite rows inside its transaction. Azure invalidates the snapshot pointer in the conditional head transaction. Search immediately builds an active-only view until maintenance publishes a new immutable snapshot. Switching back retains shared decisions made since the first switch.

Azure keeps the active ID on the space head. From the first rebuild onward, each generation has a separate `generation!<id>` row in the space partition, including its notes, model and previous ID. Backups preserve these rows. On legacy spaces the inline list remains authoritative until a conditional head write completes migration.

A large correction commits the accepted directive and review, audit journal and pending correction marker together. Readers apply the decision to matching older claims until background writes finish in batches of at most 90 table actions. These writes preserve the original revision. Maintenance resumes interrupted batches.
