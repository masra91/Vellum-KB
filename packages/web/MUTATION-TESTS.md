# Human Viewer mutation results

**70 of 70 probes killed.** The original 53 tests caught 26. The expanded 105-test suite caught all 44 baseline survivors. Both clean controls passed. Counts apply only to the substitutions listed here.

| Scope | Probes | Existing kills | New kills | Remaining |
| --- | ---: | ---: | ---: | ---: |
| Live client and session state | 28 | 14 | 14 | 0 |
| Excerpts and highlighting | 10 | 4 | 6 | 0 |
| File types and size | 10 | 2 | 8 | 0 |
| Demo isolation and extraction | 12 | 2 | 10 | 0 |
| Design rule detector | 7 | 1 | 6 | 0 |
| Stylesheet regressions | 3 | 3 | 0 | 0 |

## Findings

The live client now drops results from canceled or superseded sessions, including delayed CSRF responses. It distinguishes timeouts from intentional cancellation so the viewer can display the timeout. An interrupted error body keeps its HTTP status. Unhealthy and malformed health responses no longer load demo data. Explicit demo mode remains available. At the time of this run, the standalone Vellum HTML preview and offline initialization also loaded demo data; both now report the viewer as offline instead.

Both result views leave titles and entity text literal. Source and claim snippets must match their expected source, a canonical JSON identifier, and the collision suffix produced by core. Tests use the real core formatter for escaped identifiers and nested delimiters. Demo note and audit sizes now count UTF-8 bytes.

File tests cover browser MIME aliases, the 10 MiB boundary, download-only HTML, excluded SVG, object URL cleanup and extraction queues. The browser uses download URLs, with disposition and response headers controlled by the server. D01–D07 change the test detector in the scratch copy. P01–P03 change only scratch CSS. No stylesheet was changed in the repository.

U08 survived the first expanded suite. A match next to another term landed on a split boundary by coincidence. The final fixture also places a mixed-case word between a space and punctuation. The entire matrix was replayed after that adjustment.

## Reproduce a row

Use the repository root with Node 24.22.1 and the workspace dependencies installed. The two revisions below pin the original and tested source trees. The tested package sources match the report commit. Build core and the server first. The local development integration test imports the built server.

```sh
npm install --no-audit --no-fund --prefer-offline --package-lock=false
npm run build --workspace=@vellum/core
npm run build --workspace=@vellum/mcp-server
```

Run the command below once per ID, changing `ID` to the first column. Set `STAGE=base` for the original suite or `STAGE=head` for the expanded suite. The same command with `ID=clean` runs the unmodified control. Each run uses a disposable archive and one Vitest worker. A kill requires a failing test in the complete suite. The command prints the failure count and exits successfully when the observed result agrees with the ledger. Parse errors, missing tests and timeouts do not count.

```sh
ID=C01 STAGE=head python3 - <<'PY'
import json, os, pathlib, subprocess, tempfile
root = pathlib.Path.cwd()
package = 'packages/web'
probe, stage = os.environ['ID'], os.environ['STAGE']
rev = {'base': '2b774981318c937258326df4f553274838458849',
       'head': 'c9fe548bbf6de1e23302cbc051f97ecc7fdb57ca'}[stage]
report = (root / package / 'MUTATION-TESTS.md').read_text()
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
    assert data['numTotalTests'] == {'base': 53, 'head': 105}[stage]
    failures = [test['title'] for suite in data['testResults'] for test in suite['assertionResults']
                if test['status'] == 'failed']
    assert bool(result.returncode) == bool(failures)
    print(probe, stage, len(failures), 'failed', failures[:1])
    expected = probe != 'clean' and (stage == 'head' or fields[5] == 'Killed')
    assert bool(failures) == expected
PY
```

## Probe ledger

Locations are relative to `packages/web/src`. Each edit replaces one literal fragment on that line. The JSON pair gives the old and new fragments. An empty replacement deletes the fragment. The witness is a failing test from the original suite for existing kills and the expanded suite for new kills. Test files are under `src/__tests__`.

### Live client and session state

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C01 | `api/client.ts:216` | `api/client.ts:234` | Swallow HTTP 400 | `["throw new ApiHttpError","if (res.status === 400) return {} as T; throw new ApiHttpError"]` | Killed | Killed | `apiClient.test.ts` NEVER silently falls back to synthetic mode on HTTP 400/401/403/404/500 errors once in live mode |
| C02 | `api/client.ts:216` | `api/client.ts:234` | Swallow HTTP 401 | `["throw new ApiHttpError","if (res.status === 401) return {} as T; throw new ApiHttpError"]` | Killed | Killed | `apiClient.test.ts` NEVER silently falls back to synthetic mode on HTTP 400/401/403/404/500 errors once in live mode |
| C03 | `api/client.ts:216` | `api/client.ts:234` | Swallow HTTP 403 | `["throw new ApiHttpError","if (res.status === 403) return {} as T; throw new ApiHttpError"]` | Killed | Killed | `apiClient.test.ts` NEVER silently falls back to synthetic mode on HTTP 400/401/403/404/500 errors once in live mode |
| C04 | `api/client.ts:216` | `api/client.ts:234` | Swallow HTTP 404 | `["throw new ApiHttpError","if (res.status === 404) return {} as T; throw new ApiHttpError"]` | Killed | Killed | `apiClient.test.ts` NEVER silently falls back to synthetic mode on HTTP 400/401/403/404/500 errors once in live mode |
| C05 | `api/client.ts:216` | `api/client.ts:234` | Swallow HTTP 500 | `["throw new ApiHttpError","if (res.status === 500) return {} as T; throw new ApiHttpError"]` | Killed | Killed | `apiClient.test.ts` NEVER silently falls back to synthetic mode on HTTP 400/401/403/404/500 errors once in live mode |
| C06 | `api/client.ts:274` | `api/client.ts:293` | Treat HTTP health errors as offline | `["'live'","'synthetic'"]` | Survived | New kill | `apiClient.test.ts` treats HTTP 400 at health as a server and propagates data errors |
| C07 | `api/client.ts:334` | `api/client.ts:355` | Sign out on wrong session status | `["=== 401","=== 403"]` | Killed | Killed | `apiClient.test.ts` represents HTTP 401 from /api/auth/session as explicit signed-out state in live mode and loads real providers |
| C08 | `api/client.ts:342` | `api/client.ts:364` | Ignore signed-out providers | `["enabledFromEndpoint ?? []","[]"]` | Killed | Killed | `apiClient.test.ts` represents HTTP 401 from /api/auth/session as explicit signed-out state in live mode and loads real providers |
| C09 | `api/client.ts:307` | `api/client.ts:328` | Reverse provider precedence | `["!== null","=== null"]` | Survived | New kill | `apiClient.test.ts` uses provider configuration and token summaries from their respective endpoints |
| C10 | `api/client.ts:331` | `api/client.ts:352` | Discard session token summaries | `["data.tokens : []","[] : []"]` | Survived | New kill | `apiClient.test.ts` uses provider configuration and token summaries from their respective endpoints |
| C11 | `api/client.ts:359` | `api/client.ts:383` | Claim failed logout succeeded | `["false","true"]` | Killed | Killed | `apiClient.test.ts` forwards all Audit Explorer filters & cursor to /api/spaces/:spaceId/audit and sends CSRF on logout without faking sign-out on error |
| C12 | `api/client.ts:361` | `api/client.ts:385` | Discard server error from logout | `["err.message","'Sign-out failed'"]` | Killed | Killed | `apiClient.test.ts` forwards all Audit Explorer filters & cursor to /api/spaces/:spaceId/audit and sends CSRF on logout without faking sign-out on error |
| C13 | `api/client.ts:190` | `api/client.ts:201` | Misspell CSRF header | `["'X-CSRF-Token'","'X-CSRF'"]` | Killed | Killed | `apiClient.test.ts` forwards all Audit Explorer filters & cursor to /api/spaces/:spaceId/audit and sends CSRF on logout without faking sign-out on error |
| C14 | `api/client.ts:183` | `api/client.ts:194` | Set JSON type on multipart | `["!multipart","true"]` | Killed | Killed | `apiClient.test.ts` sends the exact file and metadata, cookie credentials and CSRF with a browser-generated boundary |
| C15 | `api/client.ts:479` | `api/client.ts:504` | Skip upload MIME normalization | `["mime === file.type","true"]` | Survived | New kill | `apiClient.test.ts` normalizes Markdown and trims form fields without setting a multipart Content-Type |
| C16 | `api/client.ts:480` | `api/client.ts:505` | Keep blank title | `["title?.trim()","title"]` | Survived | New kill | `apiClient.test.ts` normalizes Markdown and trims form fields without setting a multipart Content-Type |
| C17 | `api/client.ts:482` | `api/client.ts:507` | Keep untrimmed file reason | `["why.trim()","why"]` | Survived | New kill | `apiClient.test.ts` normalizes Markdown and trims form fields without setting a multipart Content-Type |
| C18 | `api/client.ts:483` | `api/client.ts:508` | Ignore upload queue flag | `["String(autoEnqueue)","'true'"]` | Killed | Killed | `apiClient.test.ts` sends the exact file and metadata, cookie credentials and CSRF with a browser-generated boundary |
| C19 | `api/client.ts:493` | `api/client.ts:518` | Do not encode source path | `["encodeURIComponent(sourceId)","sourceId"]` | Killed | Killed | `apiClient.test.ts` sends the exact file and metadata, cookie credentials and CSRF with a browser-generated boundary |
| C20 | `api/client.ts:493` | `api/client.ts:518` | Download even when preview requested | `["inline ?","false ?"]` | Killed | Killed | `apiClient.test.ts` sends the exact file and metadata, cookie credentials and CSRF with a browser-generated boundary |
| C21 | `api/client.ts:414` | `api/client.ts:439` | Drop extra search kinds | `["opts.kinds.join(',')","opts.kinds[0]"]` | Survived | New kill | `apiClient.test.ts` encodes search filters, relays cancellation to fetch and cleans up after completion |
| C22 | `api/client.ts:415` | `api/client.ts:440` | Ignore search limit | `["String(opts.limit)","'30'"]` | Survived | New kill | `apiClient.test.ts` encodes search filters, relays cancellation to fetch and cleans up after completion |
| C23 | `api/client.ts:420` | `api/client.ts:445` | Drop search cancellation | `["opts?.signal","undefined"]` | Survived | New kill | `apiClient.test.ts` encodes search filters, relays cancellation to fetch and cleans up after completion |
| C24 | `api/client.ts:95` | `api/client.ts:95` | Ignore external abort | `["'abort'","'cancel'"]` | Survived | New kill | `apiClient.test.ts` encodes search filters, relays cancellation to fetch and cleans up after completion |
| C25 | `api/client.ts:102` | `api/client.ts:102` | Leak request timeout | `["clearTimeout(timer);",""]` | Survived | New kill | `apiClient.test.ts` clears completed timers and interrupts a pending search at five seconds |
| C26 | `api/client.ts:104` | `api/client.ts:104` | Leak abort listener | `["'abort'","'cancel'"]` | Survived | New kill | `apiClient.test.ts` encodes search filters, relays cancellation to fetch and cleans up after completion |
| C27 | `api/client.ts:85` | `api/client.ts:85` | Double timeout | `["timeoutMs);","timeoutMs * 2);"]` | Survived | New kill | `apiClient.test.ts` clears completed timers and interrupts a pending search at five seconds |
| C28 | `api/client.ts:366` | `api/client.ts:391` | Keep demo state on logout | `["this.store = undefined;",""]` | Survived | New kill | `apiClient.test.ts` drops demo changes at logout, even when a new study opens on the same client |

### Excerpts and highlighting

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| U01 | `lib/format.ts:140` | `lib/format.ts:172` | Keep valid fence visible | `{"base":["text = excerpt(text);",""],"head":["if (sourceId !== null) text = excerpt(text, sourceId);",""]}` | Killed | Killed | `syntheticStore.test.ts` unwraps only the matching outer snippet fence for both result views |
| U02 | `lib/format.ts:132` | `lib/format.ts:154` | Allow prefix before envelope | `["/^---","/---"]` | Survived | New kill | `displayContracts.test.ts` keeps the whole input visible for prefix |
| U03 | `lib/format.ts:134` | `lib/format.ts:156` | Drop collision suffix | `["header[1]","header[1].replace(/#+$/, \"\")"]` | Killed | Killed | `syntheticStore.test.ts` unwraps only the matching outer snippet fence for both result views |
| U04 | `lib/format.ts:135` | `lib/format.ts:158` | Allow trailing bytes after close | `["text.endsWith(end)","text.includes(end)"]` | Killed | Killed | `syntheticStore.test.ts` unwraps only the matching outer snippet fence for both result views |
| U05 | `lib/format.ts:135` | `lib/format.ts:166` | Lose first character | `["header[0].length","header[0].length + 1"]` | Killed | Killed | `syntheticStore.test.ts` unwraps only the matching outer snippet fence for both result views |
| U06 | `lib/format.ts:145` | `lib/format.ts:177` | Mark one-character words | `[">= 2",">= 1"]` | Survived | New kill | `displayContracts.test.ts` matches repeated literal terms without empty segments, regex wildcards or single letters |
| U07 | `lib/format.ts:146` | `lib/format.ts:178` | Read literal terms as regex | `["'\\\\$&'","'$&'"]` | Survived | New kill | `displayContracts.test.ts` matches repeated literal terms without empty segments, regex wildcards or single letters |
| U08 | `lib/format.ts:149` | `lib/format.ts:181` | Split case-sensitively | `["'gi'","'g'"]` | Survived | New kill | `displayContracts.test.ts` matches repeated literal terms without empty segments, regex wildcards or single letters |
| U09 | `lib/format.ts:152` | `lib/format.ts:184` | Return empty segments | `["> 0",">= 0"]` | Survived | New kill | `displayContracts.test.ts` matches repeated literal terms without empty segments, regex wildcards or single letters |
| U10 | `lib/format.ts:155` | `lib/format.ts:187` | Mark case-sensitively | `["'i'","''"]` | Survived | New kill | `displayContracts.test.ts` matches repeated literal terms without empty segments, regex wildcards or single letters |

### File types and size

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M01 | `lib/sourceFiles.ts:51` | `lib/sourceFiles.ts:51` | Exclude GIF preview | `["\u007cgif",""]` | Killed | Killed | `fileSources.test.ts` retains legacy text notes and restricts preview to raster image types |
| M02 | `lib/sourceFiles.ts:71` | `lib/sourceFiles.ts:71` | Reject 10 MiB | `["size >","size >="]` | Killed | Killed | `fileSources.test.ts` guards size, type, signature, filename and rationale before making any changes |
| M03 | `lib/sourceFiles.ts:60` | `lib/sourceFiles.ts:60` | Lose generic binary MIME recovery | `["'application/octet-stream'","'binary'"]` | Survived | New kill | `displayContracts.test.ts` normalizes study.pdf with browser type "application/octet-stream" |
| M04 | `lib/sourceFiles.ts:61` | `lib/sourceFiles.ts:61` | Ignore plain-text Markdown association | `["'text/plain'","'text'"]` | Survived | New kill | `displayContracts.test.ts` normalizes log.md with browser type "text/plain" |
| M05 | `lib/sourceFiles.ts:62` | `lib/sourceFiles.ts:62` | Drop Markdown MIME alias | `["'text/x-markdown'","'markdown'"]` | Survived | New kill | `displayContracts.test.ts` normalizes log.md with browser type "text/x-markdown" |
| M06 | `lib/sourceFiles.ts:63` | `lib/sourceFiles.ts:63` | Drop CSV MIME alias | `["'application/vnd.ms-excel'","'excel'"]` | Survived | New kill | `displayContracts.test.ts` normalizes log.csv with browser type "application/vnd.ms-excel" |
| M07 | `lib/sourceFiles.ts:57` | `lib/sourceFiles.ts:57` | Lose uppercase extension fallback | `["?.toLowerCase()",""]` | Survived | New kill | `displayContracts.test.ts` normalizes LOG.MD with browser type "" |
| M08 | `lib/sourceFiles.ts:59` | `lib/sourceFiles.ts:59` | Keep MIME parameters | `[".split(';')[0]",""]` | Survived | New kill | `displayContracts.test.ts` normalizes log.txt with browser type "text/plain; charset=utf-8" |
| M09 | `lib/sourceFiles.ts:43` | `lib/sourceFiles.ts:43` | Lose original JPEG badge | `["formats.has(ext)","false"]` | Survived | New kill | `displayContracts.test.ts` recognizes filename-only originals and preserves a matching JPEG extension |
| M10 | `lib/sourceFiles.ts:37` | `lib/sourceFiles.ts:37` | Miss legacy file with only name | `["source.originalFilename \u007c\u007c ",""]` | Survived | New kill | `displayContracts.test.ts` recognizes filename-only originals and preserves a matching JPEG extension |

### Demo isolation and extraction

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S01 | `data/syntheticFallback.ts:3181` | `data/syntheticFallback.ts:3181` | Route all demo uploads to default space | `["input.spaceId","'personal-lab'"]` | Survived | New kill | `fileSources.test.ts` isolates a new original, its work and its audit from other spaces and studies |
| S02 | `data/syntheticFallback.ts:3159` | `data/syntheticFallback.ts:3159` | Lose OCR hint | `["'ocr'","'text'"]` | Survived | New kill | `fileSources.test.ts` keeps OCR work separate from unqueued notes and reports exact pagination boundaries |
| S03 | `data/syntheticFallback.ts:3160` | `data/syntheticFallback.ts:3160` | Disable claim extraction | `["extractClaims: true","extractClaims: false"]` | Survived | New kill | `fileSources.test.ts` isolates a new original, its work and its audit from other spaces and studies |
| S04 | `data/syntheticFallback.ts:3217` | `data/syntheticFallback.ts:3217` | Ignore extraction opt-out | `["input.autoEnqueue === false","false"]` | Killed | Killed | `fileSources.test.ts` queues OCR and records a scoped upload with exact rationale and original bytes |
| S05 | `data/syntheticFallback.ts:3217` | `data/syntheticFallback.ts:3217` | Queue OCR for plain text | `["'extract_source'","'extract_text'"]` | Killed | Killed | `fileSources.test.ts` extracts txt without mounting markup or changing the original |
| S06 | `data/syntheticFallback.ts:3223` | `data/syntheticFallback.ts:3223` | Keep untrimmed audit reason | `["input.why.trim()","input.why"]` | Survived | New kill | `fileSources.test.ts` isolates a new original, its work and its audit from other spaces and studies |
| S07 | `data/syntheticFallback.ts:3434` | `data/syntheticFallback.ts:3434` | Recreate URL on every read | `["??=","="]` | Survived | New kill | `fileSources.test.ts` isolates a new original, its work and its audit from other spaces and studies |
| S08 | `data/syntheticFallback.ts:3441` | `data/syntheticFallback.ts:3441` | Retain originals after release | `["originals.clear();",""]` | Survived | New kill | `fileSources.test.ts` isolates a new original, its work and its audit from other spaces and studies |
| S09 | `data/syntheticFallback.ts:3395` | `data/syntheticFallback.ts:3395` | Advertise phantom page | `["> limit",">= limit"]` | Survived | New kill | `fileSources.test.ts` keeps OCR work separate from unqueued notes and reports exact pagination boundaries |
| S10 | `data/syntheticFallback.ts:3398` | `data/syntheticFallback.ts:3398` | Remove demo abstention | `["true","false"]` | Survived | New kill | `fileSources.test.ts` keeps OCR work separate from unqueued notes and reports exact pagination boundaries |
| S11 | `data/syntheticFallback.ts:3599` | `data/syntheticFallback.ts:3599` | Ignore queue status | `["status ?","false ?"]` | Survived | New kill | `fileSources.test.ts` isolates a new original, its work and its audit from other spaces and studies |
| S12 | `data/syntheticFallback.ts:3470` | `data/syntheticFallback.ts:3470` | Queue opted-out note | `["input.autoEnqueueExtract === false","false"]` | Survived | New kill | `fileSources.test.ts` keeps OCR work separate from unqueued notes and reports exact pagination boundaries |

### Design rule detector

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D01 | `__tests__/designRules.test.ts:32` | `__tests__/designRules.test.ts:32` | Miss logical borders | `["left\u007cinline-start","left"]` | Killed | Killed | `designRules.test.ts` detects forbidden stripe in .row { border-inline-start: 10px solid var(--gold); } |
| D02 | `__tests__/designRules.test.ts:32` | `__tests__/designRules.test.ts:32` | Miss width longhands | `["-width\u007c-color","-color"]` | Survived | New kill | `designRules.test.ts` detects forbidden stripe in .row { border-inline-start-width: 3px } |
| D03 | `__tests__/designRules.test.ts:29` | `__tests__/designRules.test.ts:29` | Miss uppercase properties | `[".toLowerCase()",""]` | Survived | New kill | `designRules.test.ts` detects forbidden stripe in .nav { BORDER-LEFT: 2px solid red } |
| D04 | `__tests__/designRules.test.ts:38` | `__tests__/designRules.test.ts:38` | Miss 2px asymmetric widths | `[">= 2","> 2"]` | Survived | New kill | `designRules.test.ts` detects forbidden stripe in .card { border-width: 0 0 0 2px } |
| D05 | `__tests__/designRules.test.ts:42` | `__tests__/designRules.test.ts:42` | Ignore inset shadow variables | `["prop.startsWith('--')","false"]` | Survived | New kill | `designRules.test.ts` detects forbidden stripe in :root { --rail: inset 3px 0 0 var(--gold) } |
| D06 | `__tests__/designRules.test.ts:48` | `__tests__/designRules.test.ts:48` | Ignore 2px shadow | `[">= 2","> 2"]` | Survived | New kill | `designRules.test.ts` detects forbidden stripe in .panel { box-shadow: inset 2px 0 0 var(--ink) } |
| D07 | `__tests__/designRules.test.ts:57` | `__tests__/designRules.test.ts:57` | Ignore pseudo gradients | `[" \u007c\u007c styles['background-image']",""]` | Survived | New kill | `designRules.test.ts` detects forbidden stripe in .item::before { left: 0; width: 4px; background-image: linear-gradient(red,blue) } |

### Stylesheet regressions

| ID | Base | Head | Change | Edit | Base result | Head result | Witness |
| --- | --- | --- | --- | --- | --- | --- | --- |
| P01 | `styles/tokens.css:9` | `styles/tokens.css:9` | Replace light vellum color | `["#f4efe3","#ffffff"]` | Killed | Killed | `designRules.test.ts` preserves exact Vellum warm-vellum light and night-study dark tokens |
| P02 | `styles/tokens.css:7` | `styles/tokens.css:7` | Add physical stripe in scratch CSS | `[":root {",":root { border-left: 3px solid red;"]` | Killed | Killed | `designRules.test.ts` HARD VISUAL RULE: ZERO thick colored left-border accent stripes in any CSS file |
| P03 | `styles/tokens.css:7` | `styles/tokens.css:7` | Add logical stripe in scratch CSS | `[":root {",":root { border-inline-start: 4px solid blue;"]` | Killed | Killed | `designRules.test.ts` HARD VISUAL RULE: ZERO thick colored left-border accent stripes in any CSS file |
