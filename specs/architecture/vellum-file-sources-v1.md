# Vellum v1 — First-Class Immutable Binary/File Sources & Hybrid Extraction

Status: **Locked Design (2026-12-25, `req_my3uckwon9ww`)**

## 1. Design Goals & Non-Negotiables
1. **Immutable originals, separate derived text:** Uploaded binary/file bytes are stored once immutably in Blob Storage under `<tenantId>/<spaceId>/sources/<sourceId>/original` (never mutated, never overwritten). Derived text lives separately under `<tenantId>/<spaceId>/sources/<sourceId>/text.txt` (keeping backward compatibility with existing text-only `raw.txt` sources).
2. **Zero paid Azure AI/OCR services & zero server-side LLM calls:** Keep Azure Container Apps Consumption lean and well under Mason's $20/mo budget.
3. **Hybrid extraction model:**
   - **Fast deterministic backend path** (pure Node/TS, zero paid APIs, zero external binaries): plain text (`text/plain`), Markdown (`text/markdown`), JSON (`application/json`), CSV (`text/csv`), HTML-to-text (`text/html`), and born-digital embedded PDF text layers (`application/pdf` via lightweight zero-bloat parser when readable text is present).
   - **Agent OCR via transactional work queue:** Scanned/image-only PDFs, raster images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`), and non-text binaries automatically get `extractionStatus: "needs_ocr"` (or `"pending_extraction"`) and enqueue an idempotent `extract_text` work item (`{ sourceId, sha256, mimeType, originalFilename, byteSize, extractionHint }`) onto the existing transactional queue. External agents claim it (`queue_claim`), download the original via authenticated HTTP (`kb_get_source_file_ref`), run OCR/vision locally on their own compute/subscription, and commit derived text + optional page/section anchors + confidence back atomically via `queue_commit` (updating `text.txt`, setting `extractionStatus: "ready"`, indexing into SQLite FTS5, and logging an immutable audit entry).
4. **Security & tenant isolation:**
   - Strict `(tenantId, spaceId)` partition isolation, `members[]` ACL checks, and fail-closed sensitivity enforcement on every upload, download, file-ref mint, and extraction commit.
   - Safe upload byte limit (default **10 MiB** per file, configurable via server option).
   - Allowlisted MIME types + **magic-byte signature verification** (rejecting MIME spoofing, e.g. executable/script disguised as `image/png` or `application/pdf`, and rejecting disallowed executable/archive types).
   - Filename sanitization & path-traversal rejection (`..`, slashes, null bytes, control chars).
   - Safe download response headers: `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Content-Disposition: attachment; filename="..."` for untrusted/active types (`text/html`, `image/svg+xml`, `application/octet-stream`, etc.) — `inline` allowed ONLY for safe raster images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) and `application/pdf` when explicitly previewed.
   - Mandatory append-only audit trail (`kb.source.upload_file`, `kb.source.download_file`, `kb.source.file_ref`, `kb.source.extract_text`, `auth.denied`) with `why` and authoritative `serverSeen`.

## 2. Additive Contract Extensions (`packages/core/src/contracts.ts`)

All existing 19 MCP tools and existing text-only `SourceRecord` fields remain 100% backward compatible.

- **`SourceRecord` additive optional fields:**
  - `mimeType?: string` (defaults to `'text/plain'` for text sources)
  - `originalFilename?: string`
  - `originalBlobRef?: string` (`<tenantId>/<spaceId>/sources/<id>/original`)
  - `textBlobRef?: string` (`<tenantId>/<spaceId>/sources/<id>/text.txt` or legacy `raw.txt`)
  - `extractionStatus?: 'ready' | 'pending_extraction' | 'needs_ocr' | 'failed'`
  - `extractionMethod?: 'inline_text' | 'backend_parser' | 'pdf_text_layer' | 'agent_ocr' | 'none'`
  - `extractionConfidence?: number`
  - `pageCount?: number`
- **`WorkItemType` additive value:** `'extract_text'`
- **`AuditAction` additive values:** `'kb.source.upload_file' | 'kb.source.download_file' | 'kb.source.file_ref' | 'kb.source.extract_text'`
- **`CommitWorkInput.result` additive optional field:**
  - `extractedText?: { sourceId: string; text: string; pages?: Array<{ page: number; text: string; section?: string }>; method?: 'agent_ocr' | 'backend_parser'; confidence?: number }`
- **Additive `SpaceStore` methods:**
  - `addFileSource(principal, input: AddFileSourceInput): Promise<AddFileSourceResult>`
  - `getSourceFile(principal, spaceId, sourceId, why): Promise<SourceFileDownload | null>`

## 3. HTTP Streaming Upload/Download & Additive MCP Tools

To avoid shipping giant base64 blobs inside MCP JSON-RPC frames:
- **HTTP Streaming Upload:** `POST /api/spaces/:spaceId/files`
  - Accepts `multipart/form-data` OR raw binary body with metadata headers (`X-Vellum-Filename`, `X-Vellum-Title`, `X-Vellum-Sensitivity`, `X-Vellum-Why`, `X-Vellum-Idempotency-Key`, `Content-Type`).
  - Enforces auth (`add_source` scope), CSRF/Origin on cookie sessions, 10 MiB streaming byte cap (413), MIME allowlist + magic-byte check (400/415), and returns `{ source, workItemId, idempotentReplay, auditEntryId }`.
- **HTTP Streaming Download:** `GET /api/spaces/:spaceId/sources/:sourceId/file`
  - Accepts normal Bearer/Session auth (`read_sources` scope) OR a short-lived (5-minute) HMAC-signed single-resource query/header file token minted by `kb_get_source_file_ref`.
  - Streams original bytes with `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and safe `Content-Disposition`.
- **3 Additive MCP Tools (total 22 tools; all existing 19 unchanged):**
  1. `kb_request_upload` (`add_source`) — mints a short-lived scoped upload token + exact `POST /api/spaces/:spaceId/files` URL + allowed MIME/byte limits so agents stream large files out-of-band over HTTP without base64 bloat.
  2. `kb_get_source_file_ref` (`read_sources`) — mints a short-lived (5-minute) scoped download URL/token + metadata (`sha256`, `mimeType`, `byteSize`, `extractionStatus`) for fetching an immutable original over HTTP (used by OCR worker agents after `queue_claim`).
  3. `kb_add_file_source` (`add_source`) — convenience tool for small binary/text files (capped at ≤512 KiB base64 in MCP JSON; larger files return guidance to use `kb_request_upload` + HTTP upload).

## 4. Future M4 Note: Opt-In Offline Container OCR (Tesseract)

Should Vellum ship an optional offline OCR binary (e.g., `tesseract-ocr` + `poppler-utils`) inside the Azure Container Apps image in M4?

- **Recommendation: Default OFF in v1; evaluate as an opt-in M4 maintenance-job flag (`VELLUM_ENABLE_LOCAL_OCR=1`).**
- **Why OFF in v1:**
  - Installing `tesseract-ocr` + `eng.traineddata` + `poppler-utils` adds ~120–180 MB to the container image, slowing scale-to-zero cold starts on Azure Container Apps Consumption.
  - CPU-heavy OCR on a 0.5 vCPU / 1 GiB Container App can cause memory spikes or extend billable vCPU-seconds under heavy batch uploads.
  - Multimodal vision agents (Claude / GPT / Gemini via external workers claiming `extract_text`) dramatically outperform Tesseract on handwritten notes, multi-column layouts, tables, diagrams, and screenshots — at **$0 extra Azure spend**.
- **When M4 opt-in makes sense:** If Mason wants completely unattended text extraction for simple clean English scans when no external agent is running, run Tesseract strictly inside the **isolated Container Apps Maintenance Job** (not the interactive HTTP/MCP replica) behind `VELLUM_ENABLE_LOCAL_OCR=1`, keeping `extractionMethod: "container_tesseract"` in provenance so agents can still upgrade low-confidence pages later via `extract_text`.
