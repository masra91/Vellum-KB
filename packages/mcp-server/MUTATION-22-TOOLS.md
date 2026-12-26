# MCP and HTTP mutation results

**88 of 88 probes killed.** The original 111 tests caught 52. The expanded 127-test suite caught all 36 baseline survivors. Both clean controls passed. Counts apply only to the substitutions listed here.

| Scope | Probes | Existing kills | New kills | Remaining |
| --- | ---: | ---: | ---: | ---: |
| MCP tools | 43 | 23 | 20 | 0 |
| HTTP transport | 27 | 19 | 8 | 0 |
| Upload parser | 9 | 4 | 5 | 0 |
| File transfer metadata and limits | 3 | 2 | 1 | 0 |
| Validation | 2 | 1 | 1 | 0 |
| Auth responses and audit | 4 | 3 | 1 | 0 |

## Findings

All 22 registered tools have an individual probe in T01–T43. Search and changes tests resume real pages in both directions between MCP and REST. Other tests check queue state, review decisions, audit fields, multipart metadata, cache headers and status codes. In the original server, a blank REST passage query returned 200 even though MCP rejected it. Both transports now use the same trimmed 1–4,096 character schema when a query is supplied, including the REST `q` alias.

**Coverage boundary.** The transfer probes change limits, displayed expiry and identity metadata. They do not change HMAC, signature comparison, or the token verifier. Ordinary regression coverage in `fileSourcesMcp.test.ts` checks scoped transfer results, expiry, conflicting credentials, idempotent upload replay, filename rejection, blocked/deleted file responses and inline framing. H22 and H23 make previews more restrictive. The results do not establish constant-time execution or constitute vulnerability testing.

L01 makes the default maximum invalid at server startup. Its failure occurs during fixture setup. All other kills are test-body failures. For H20 and L03, the new assertions extend existing test cases.

## Reproduce a row

Use the repository root with Node 24.22.1 and the workspace dependencies installed. The two revisions below pin the original and tested source trees. The tested package sources match the report commit. Build core and the server first. The local development integration test imports the built server.

```sh
npm install --no-audit --no-fund --prefer-offline --package-lock=false
npm run build --workspace=@vellum/core
npm run build --workspace=@vellum/mcp-server
```

Run the command below once per ID, changing `ID` to the first column. Set `STAGE=base` for the original suite or `STAGE=head` for the expanded suite. The same command with `ID=clean` runs the unmodified control. Each run uses a disposable archive and one Vitest worker. A kill requires a failing test in the complete suite. The command prints the failure count and exits successfully when the observed result agrees with the ledger. Parse errors, missing tests and timeouts do not count.

```sh
ID=T01 STAGE=head python3 - <<'PY'
import json, os, pathlib, subprocess, tempfile
root = pathlib.Path.cwd()
package = 'packages/mcp-server'
probe, stage = os.environ['ID'], os.environ['STAGE']
rev = {'base': '2b774981318c937258326df4f553274838458849',
       'head': 'c445ca12c71c0d8c700a4e25de7b1b3f0f12da9c'}[stage]
report = (root / package / 'MUTATION-22-TOOLS.md').read_text()
with tempfile.TemporaryDirectory(prefix='vellum-probe-') as tmp:
    work = pathlib.Path(tmp).resolve()
    archive = subprocess.check_output(['git', 'archive', rev, '--', package,
                                      'tsconfig.base.json', 'package.json', 'infra/local-dev.mjs'])
    subprocess.run(['tar', 'xf', '-', '-C', work], input=archive, check=True)
    (work / 'node_modules').symlink_to(root / 'node_modules')
    if probe != 'clean':
        row, = [s for s in report.splitlines() if s.startswith('| ' + probe + ' | ')]
        fields = row.split(' | ')
        target = fields[1 if stage == 'base' else 2].strip(chr(96))
        filename, line = target.rsplit(':', 1)
        path = work / package / 'src' / filename
        parts = path.read_text().splitlines(keepends=True)
        edit = json.loads(fields[4].strip(chr(96)))
        old, new = edit if isinstance(edit, list) else edit[stage]
        i = int(line) - 1
        assert parts[i].count(old) == 1
        parts[i] = parts[i].replace(old, new, 1)
        path.write_text(''.join(parts))
    result = subprocess.run(['npx', 'vitest', 'run', '--root', package, '--maxWorkers=1',
                             '--no-file-parallelism', '--reporter=json',
                             '--outputFile=' + str(work / 'result.json')], cwd=work)
    data = json.loads((work / 'result.json').read_text())
    assert data['numTotalTests'] == {'base': 111, 'head': 127}[stage]
    failures = [test['title'] for suite in data['testResults'] for test in suite['assertionResults']
                if test['status'] == 'failed']
    assert bool(result.returncode) == bool(failures)
    print(probe, stage, len(failures), 'failed', failures[:1])
    expected = probe != 'clean' and (stage == 'head' or fields[5] == 'Killed')
    assert bool(failures) == expected
PY
```

## Probe ledger

Locations are relative to `packages/mcp-server/src`. Each edit replaces one literal fragment on that line. The JSON pair gives the old and new fragments. An empty replacement deletes the fragment. The witness is a failing test from the original suite for existing kills and the expanded suite for new kills. Test files are under `src/__tests__`.

### MCP tools

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T01 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore currentOnly | `["query, options","query, { ...options, currentOnly: false }"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| T02 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore since | `["query, options","query, { ...options, since: undefined }"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| T03 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore until | `["query, options","query, { ...options, until: undefined }"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| T04 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore sortBy | `["query, options","query, { ...options, sortBy: 'relevance' }"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| T05 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore cursor | `["query, options","query, { ...options, cursor: undefined }"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| T06 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore kinds | `["query, options","query, { ...options, kinds: undefined }"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| T07 | `mcpTools.ts:437` | `mcpTools.ts:437` | `kb_search` ignore limit | `["query, options","query, { ...options, limit: undefined }"]` | Killed | Killed | `adversarialMcp.test.ts` filters all recall and fenced work for shareable clearance |
| T08 | `mcpTools.ts:423` | `mcpTools.ts:423` | `kb_search` shorten cursor cap | `["512","511"]` | Survived | New kill | `recallContracts.test.ts` validates search enums, booleans, cursor length and date ranges at the appropriate layer |
| T09 | `mcpTools.ts:422` | `mcpTools.ts:422` | `kb_search` rename recency | `["'recency'","'recent'"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| T10 | `mcpTools.ts:466` | `mcpTools.ts:466` | `kb_evidence` suppress abstention | `["}),","}).then(result => ({ ...result, abstentionRecommended: false })),"]` | Killed | Killed | `recall.test.ts` centers passages without changing quote priority and separates weak from absent evidence |
| T11 | `mcpTools.ts:464` | `mcpTools.ts:464` | `kb_evidence` drop limit | `["args.limit","undefined"]` | Killed | Killed | `adversarialMcp.test.ts` filters all recall and fenced work for internal clearance |
| T12 | `mcpTools.ts:496` | `mcpTools.ts:496` | `kb_get_entity` lose ambiguity | `["return found ??","return found ? { ...found, ambiguous: false } :"]` | Killed | Killed | `recall.test.ts` frames claim and source snippets and returns visible homonyms, acronyms and scoped provenance |
| T13 | `mcpTools.ts:496` | `mcpTools.ts:496` | `kb_get_entity` drop candidates | `["return found ??","return found ? { ...found, candidates: [] } :"]` | Killed | Killed | `recall.test.ts` frames claim and source snippets and returns visible homonyms, acronyms and scoped provenance |
| T14 | `mcpTools.ts:525` | `mcpTools.ts:525` | `kb_get_connections` omit reason | `["args.why","undefined"]` | Survived | New kill | `toolContracts.test.ts` keeps a mixed citation verdict false and records the reason for traversing a link |
| T15 | `mcpTools.ts:564` | `mcpTools.ts:564` | `kb_get_source_passage` drop query | `["args.query","undefined"]` | Killed | Killed | `recall.test.ts` centers passages without changing quote priority and separates weak from absent evidence |
| T16 | `mcpTools.ts:566` | `mcpTools.ts:566` | `kb_get_source_passage` ignore budget | `["args.maxChars","undefined"]` | Killed | Killed | `recall.test.ts` centers passages without changing quote priority and separates weak from absent evidence |
| T17 | `mcpTools.ts:541` | `mcpTools.ts:541` | `kb_get_source_passage` reject maximum | `["20_000","19_999"]` | Survived | New kill | `recallContracts.test.ts` centers an exact budget on the q alias, prefers query and enforces the passage bounds |
| T18 | `mcpTools.ts:539` | `validation.ts:4` | `kb_get_source_passage` shorten query cap | `["4096","4095"]` | Survived | New kill | `recallContracts.test.ts` centers an exact budget on the q alias, prefers query and enforces the passage bounds |
| T19 | `mcpTools.ts:554` | `mcpTools.ts:554` | `kb_get_source_passage` require admin | `["'read_sources'","'admin'"]` | Killed | Killed | `adversarialMcp.test.ts` enforces each scope and exact space before dispatch, with one denial per refusal |
| T20 | `mcpTools.ts:599` | `mcpTools.ts:599` | `kb_list_changes` ignore limit | `["since, options","since, { ...options, limit: undefined }"]` | Killed | Killed | `recall.test.ts` budgets change pages across kinds and rejects mismatched and malformed cursors |
| T21 | `mcpTools.ts:599` | `mcpTools.ts:599` | `kb_list_changes` ignore cursor | `["since, options","since, { ...options, cursor: undefined }"]` | Survived | New kill | `recallContracts.test.ts` round-trips source-only change pages without gaps or incidental audit records |
| T22 | `mcpTools.ts:599` | `mcpTools.ts:599` | `kb_list_changes` ignore kinds | `["since, options","since, { ...options, kinds: undefined }"]` | Killed | Killed | `recall.test.ts` budgets change pages across kinds and rejects mismatched and malformed cursors |
| T23 | `mcpTools.ts:600` | `mcpTools.ts:600` | `kb_list_changes` discard sanitized audit rows | `["result.auditEntries.map(sanitizeAuditEntry)","[]"]` | Killed | Killed | `adversarialMcp.test.ts` redacts before failWork and on MCP and REST reads of legacy work and audit responses |
| T24 | `mcpTools.ts:640` | `mcpTools.ts:640` | `kb_check_citations` accept mixed results | `["every","some"]` | Survived | New kill | `toolContracts.test.ts` keeps a mixed citation verdict false and records the reason for traversing a link |
| T25 | `mcpTools.ts:680` | `mcpTools.ts:680` | `kb_add_source` lose effective date | `["principal, args","principal, { ...args, effectiveAt: undefined }"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| T26 | `mcpTools.ts:716` | `mcpTools.ts:716` | `kb_request_upload` advertise PUT | `["'POST'","'PUT'"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| T27 | `mcpTools.ts:720` | `mcpTools.ts:720` | `kb_request_upload` empty format list | `["ALLOWED_FILE_MIMES","[]"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| T28 | `mcpTools.ts:779` | `mcpTools.ts:779` | `kb_get_source_file_ref` omit digest metadata | `["source.contentHash","undefined"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| T29 | `mcpTools.ts:783` | `mcpTools.ts:783` | `kb_get_source_file_ref` omit extraction state | `["source.extractionStatus","undefined"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| T30 | `mcpTools.ts:845` | `mcpTools.ts:845` | `kb_add_file_source` ignore queue opt-out | `["...args, bytes","...args, autoEnqueue: true, bytes"]` | Killed | Killed | `fileSourcesMcp.test.ts` lists the 22 additive tools and limits inline base64 on decoded bytes, including padding |
| T31 | `mcpTools.ts:385` | `mcpTools.ts:385` | `kb_add_file_source` reject exact cap | `["> maxBytes",">= maxBytes"]` | Killed | Killed | `fileSourcesMcp.test.ts` lists the 22 additive tools and limits inline base64 on decoded bytes, including padding |
| T32 | `mcpTools.ts:873` | `mcpTools.ts:873` | `kb_add_directive` discard payload | `["principal, args","principal, { ...args, payload: {} }"]` | Survived | New kill | `toolContracts.test.ts` preserves directive details and the decision note when filtering resolved reviews |
| T33 | `mcpTools.ts:896` | `mcpTools.ts:896` | `kb_list_reviews` ignore status | `["args.status","undefined"]` | Survived | New kill | `toolContracts.test.ts` preserves directive details and the decision note when filtering resolved reviews |
| T34 | `mcpTools.ts:928` | `mcpTools.ts:928` | `kb_resolve_review` omit note | `["principal, args","principal, { ...args, note: undefined }"]` | Survived | New kill | `toolContracts.test.ts` preserves directive details and the decision note when filtering resolved reviews |
| T35 | `mcpTools.ts:964` | `mcpTools.ts:964` | `queue_enqueue` lose priority | `["principal, args","principal, { ...args, priority: undefined }"]` | Survived | New kill | `toolContracts.test.ts` leases only matching work, renews its deadline, and reports retryable failures as queued |
| T36 | `mcpTools.ts:991` | `mcpTools.ts:991` | `queue_claim` ignore capabilities | `["principal, args","principal, { ...args, capabilities: undefined }"]` | Killed | Killed | `mcpServer.test.ts` redacts secrets and paths in queue_fail.error before storage and in MCP/REST workItem.errors responses |
| T37 | `mcpTools.ts:1025` | `mcpTools.ts:1025` | `queue_heartbeat` ignore extension | `["principal, args","principal, { ...args, extendSeconds: 5 }"]` | Survived | New kill | `toolContracts.test.ts` leases only matching work, renews its deadline, and reports retryable failures as queued |
| T38 | `mcpTools.ts:1068` | `mcpTools.ts:1068` | `queue_commit` omit agent metadata | `["principal, args","principal, { ...args, agentMeta: undefined }"]` | Killed | Killed | `adversarialMcp.test.ts` records every tool in order, with server-owned facts, immutable history and no live lease in the audit |
| T39 | `mcpTools.ts:1102` | `mcpTools.ts:1102` | `queue_fail` disable retry | `["...args, why","...args, retryable: false, why"]` | Survived | New kill | `toolContracts.test.ts` leases only matching work, renews its deadline, and reports retryable failures as queued |
| T40 | `mcpTools.ts:1130` | `mcpTools.ts:1130` | `queue_status` invert includeItems | `["=== false","=== true"]` | Survived | New kill | `toolContracts.test.ts` leases only matching work, renews its deadline, and reports retryable failures as queued |
| T41 | `mcpTools.ts:1163` | `mcpTools.ts:1163` | `queue_requeue_dead_letter` replace reason | `["args.why","'Requeued'"]` | Survived | New kill | `toolContracts.test.ts` pages one work item’s audit history through requeue and commit without unrelated actions |
| T42 | `mcpTools.ts:1200` | `mcpTools.ts:1200` | `audit_query` ignore subject | `["principal, args","principal, { ...args, subjectId: undefined }"]` | Killed | Killed | `adversarialMcp.test.ts` filters all recall and fenced work for shareable clearance |
| T43 | `mcpTools.ts:1200` | `mcpTools.ts:1200` | `audit_query` restart pagination | `["principal, args","principal, { ...args, cursor: undefined }"]` | Survived | New kill | `toolContracts.test.ts` pages one work item’s audit history through requeue and commit without unrelated actions |

### HTTP transport

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| H01 | `httpServer.ts:711` | `httpServer.ts:711` | Search ignore currentOnly | `["current === 'true'","false"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| H02 | `httpServer.ts:711` | `httpServer.ts:711` | Search always rank by relevance | `["sortBy,","sortBy: \"relevance\","]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| H03 | `httpServer.ts:711` | `httpServer.ts:711` | Search restart pagination | `["params.get('cursor')","null"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| H04 | `httpServer.ts:712` | `httpServer.ts:712` | Search ignore since | `["params.get('since')","null"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| H05 | `httpServer.ts:713` | `httpServer.ts:713` | Search ignore until | `["params.get('until')","null"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| H06 | `httpServer.ts:710` | `httpServer.ts:710` | Search reject maximum page | `["1, 200","1, 199"]` | Survived | New kill | `recallContracts.test.ts` resumes the same date window, sort, kinds and current revision filter in both directions |
| H07 | `httpServer.ts:709` | `httpServer.ts:709` | Search drop kind filters | `["kinds?.length","false"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| H08 | `httpServer.ts:730` | `httpServer.ts:729` | Passage ignore query | `["params.get('query')","null"]` | Killed | Killed | `recall.test.ts` centers passages without changing quote priority and separates weak from absent evidence |
| H09 | `httpServer.ts:730` | `httpServer.ts:729` | Passage ignore q alias | `["params.get('q')","null"]` | Survived | New kill | `recallContracts.test.ts` centers an exact budget on the q alias, prefers query and enforces the passage bounds |
| H10 | `httpServer.ts:732` | `httpServer.ts:734` | Passage ignore character budget | `["params.get('maxChars')","null"]` | Killed | Killed | `recall.test.ts` centers passages without changing quote priority and separates weak from absent evidence |
| H11 | `httpServer.ts:743` | `httpServer.ts:745` | Changes ignore limit | `["params.get('limit')","null"]` | Survived | New kill | `recallContracts.test.ts` validates search enums, booleans, cursor length and date ranges at the appropriate layer |
| H12 | `httpServer.ts:744` | `httpServer.ts:746` | Changes lose cursor | `["params.get('cursor')","null"]` | Killed | Killed | `recall.test.ts` budgets change pages across kinds and rejects mismatched and malformed cursors |
| H13 | `httpServer.ts:742` | `httpServer.ts:744` | Changes lose kinds | `["kinds as","undefined as"]` | Killed | Killed | `recall.test.ts` budgets change pages across kinds and rejects mismatched and malformed cursors |
| H14 | `httpServer.ts:746` | `httpServer.ts:748` | Changes discard sanitized audit rows | `["result.auditEntries.map(sanitizeAuditEntry)","[]"]` | Survived | New kill | `recallContracts.test.ts` sanitizes legacy worker diagnostics in both change feeds without changing stored history |
| H15 | `httpServer.ts:751` | `httpServer.ts:753` | Evidence ignore limit | `["params.get('limit')","null"]` | Survived | New kill | `recallContracts.test.ts` validates search enums, booleans, cursor length and date ranges at the appropriate layer |
| H16 | `httpServer.ts:157` | `httpServer.ts:157` | Invalid input mapped to 500 | `["400","500"]` | Killed | Killed | `fileSourcesMcp.test.ts` rejects invalid metadata, spoofed payloads, traversal and unsupported MIME types |
| H17 | `httpServer.ts:350` | `httpServer.ts:350` | Unauthenticated mapped to 403 | `["authResult.status","403"]` | Killed | Killed | `adversarialHttp.test.ts` audits unauthenticated REST and MCP requests once without recording credentials or query values |
| H18 | `httpServer.ts:154` | `httpServer.ts:154` | Forbidden mapped to 400 | `["403","400"]` | Killed | Killed | `adversarialHttp.test.ts` isolates every Viewer route across equal tenant-local space ids, grants and membership |
| H19 | `httpServer.ts:153` | `httpServer.ts:153` | Missing resource mapped to 400 | `["404","400"]` | Killed | Killed | `adversarialHttp.test.ts` isolates every Viewer route across equal tenant-local space ids, grants and membership |
| H20 | `httpServer.ts:156` | `httpServer.ts:156` | Unsupported MIME mapped to 400 | `["415","400"]` | Survived | New kill | `fileSourcesMcp.test.ts` rejects invalid metadata, spoofed payloads, traversal and unsupported MIME types |
| H21 | `httpServer.ts:553` | `httpServer.ts:553` | Upload replay reported as new | `["? 200","? 201"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| H22 | `httpServer.ts:580` | `httpServer.ts:580` | Inline preview blocked | `["SAMEORIGIN","DENY"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| H23 | `httpServer.ts:581` | `httpServer.ts:581` | Inline policy blocks same-origin | `["'self'","'none'"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| H24 | `httpServer.ts:586` | `httpServer.ts:586` | Download ETag uses filename | `["file.sha256","file.filename"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| H25 | `httpServer.ts:573` | `httpServer.ts:573` | Unavailable download mapped to 400 | `["404","400"]` | Killed | Killed | `fileSourcesMcp.test.ts` fails closed on unauthenticated, missing scope, membership, space, sensitivity or tenant access |
| H26 | `httpServer.ts:487` | `httpServer.ts:487` | Refuse a single transfer credential | `["=== 1","=== 0"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| H27 | `httpServer.ts:317` | `httpServer.ts:317` | Rejected transfer returns 403 | `["401","403"]` | Killed | Killed | `fileSourcesMcp.test.ts` binds signed grants to kind, source, space, identity and expiry with no credential fallback |

### Upload parser

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F01 | `fileUpload.ts:27` | `fileUpload.ts:27` | Oversize mapped to bad request | `["413","400"]` | Killed | Killed | `fileSourcesMcp.test.ts` returns 413 on oversized declared and chunked bodies even without a Content-Length |
| F02 | `fileUpload.ts:192` | `fileUpload.ts:192` | Reject exact byte cap | `["> maxBytes",">= maxBytes"]` | Killed | Killed | `fileSourcesMcp.test.ts` accepts exactly 10 MiB over the file route and streams the full original back |
| F03 | `fileUpload.ts:21` | `fileUpload.ts:21` | Invert multipart queue flag | `["=== 'true'","=== 'false'"]` | Survived | New kill | `fileSourcesMcp.test.ts` honors form metadata over raw-upload defaults and distinguishes duplicate parts |
| F04 | `fileUpload.ts:79` | `fileUpload.ts:79` | Reject 70-character boundary | `["1,70","1,69"]` | Survived | New kill | `fileSourcesMcp.test.ts` honors form metadata over raw-upload defaults and distinguishes duplicate parts |
| F05 | `fileUpload.ts:109` | `fileUpload.ts:109` | Misclassify duplicate file | `["duplicate file part","duplicate form field"]` | Survived | New kill | `fileSourcesMcp.test.ts` honors form metadata over raw-upload defaults and distinguishes duplicate parts |
| F06 | `fileUpload.ts:112` | `fileUpload.ts:112` | Misclassify duplicate scalar | `["duplicate form field","duplicate file part"]` | Survived | New kill | `fileSourcesMcp.test.ts` honors form metadata over raw-upload defaults and distinguishes duplicate parts |
| F07 | `fileUpload.ts:128` | `fileUpload.ts:128` | Drop boundary-like data | `["0, next","0, at"]` | Killed | Killed | `fileSourcesMcp.test.ts` handles multipart fields, delimiters and binary data split across single-byte chunks |
| F08 | `fileUpload.ts:219` | `fileUpload.ts:219` | Headers override multipart metadata | `["form?.fields.get(name) ?? req.headers['x-vellum-' + header]","req.headers['x-vellum-' + header] ?? form?.fields.get(name)"]` | Survived | New kill | `fileSourcesMcp.test.ts` honors form metadata over raw-upload defaults and distinguishes duplicate parts |
| F09 | `fileUpload.ts:224` | `fileUpload.ts:224` | Ignore raw idempotency key | `["idempotency-key","idempotency"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |

### File transfer metadata and limits

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L01 | `fileTokens.ts:31` | `fileTokens.ts:31` | Reject configured maximum | `["configured > MAX_FILE_UPLOAD_BYTES","configured >= MAX_FILE_UPLOAD_BYTES"]` | Killed | Killed | `adversarialHttp.test.ts` audits unauthenticated REST and MCP requests once without recording credentials or query values |
| L02 | `fileTokens.ts:64` | `fileTokens.ts:64` | Report expiry one second early | `["new Date(exp)","new Date(exp - 1000)"]` | Killed | Killed | `fileSourcesMcp.test.ts` processes image/png from upload to original download, anchored OCR and evidence |
| L03 | `fileTokens.ts:87` | `fileTokens.ts:87` | Mislabel transfer identity | `["File transfer","Anonymous"]` | Survived | New kill | `fileSourcesMcp.test.ts` binds signed grants to kind, source, space, identity and expiry with no credential fallback |

### Validation

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V01 | `validation.ts:6` | `validation.ts:9` | Reject date-only ISO values | `["true","val.includes('T')"]` | Killed | Killed | `recall.test.ts` validates dates, filters old revisions and resumes the same search via REST |
| V02 | `validation.ts:19` | `validation.ts:22` | Reject repeated references | `["continue","return true"]` | Survived | New kill | `toolContracts.test.ts` accepts repeated references in otherwise ordinary in-memory payloads |

### Auth responses and audit

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A01 | `authTypes.ts:86` | `authTypes.ts:86` | Omit local providers | `["[...providers]","[]"]` | Survived | New kill | `toolContracts.test.ts` exposes configured providers as independent snapshots for both resolver types |
| A02 | `authTypes.ts:170` | `authTypes.ts:170` | Omit static providers | `["[...providers]","[]"]` | Killed | Killed | `mcpServer.test.ts` serves /api/auth/session and /api/spaces honoring allowedSpaces |
| A03 | `authTypes.ts:240` | `authTypes.ts:240` | Lose granted scopes from denial audit | `["[...principal.scopes]","[]"]` | Killed | Killed | `adversarialMcp.test.ts` enforces each scope and exact space before dispatch, with one denial per refusal |
| A04 | `authTypes.ts:262` | `authTypes.ts:262` | Mislabel denied space in audit | `["space_not_allowed","missing_scope"]` | Killed | Killed | `adversarialMcp.test.ts` enforces each scope and exact space before dispatch, with one denial per refusal |
