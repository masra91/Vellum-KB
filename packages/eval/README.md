# Vellum MCP recall evaluation

A deterministic retrieval benchmark and an optional headless-agent runner. The [retrieval scorecards](BASELINE-SCORECARD.md) and [200–10,000 document scaling study](SCALE-10K-BENCHMARK.md) cover the current in-memory Vellum server. They measure lexical ranking, graph and provenance tools, isolation and file handling. They say nothing about the accuracy of a live model.

## Reproduce

Use Node 24 with built-in SQLite and FTS5. Run from the workspace root. There are no new external dependencies. No account, Azure resource, pre-existing database, corpus download or model is needed.

```sh
npm install --no-audit --no-fund --prefer-offline --package-lock=false
npm run build --workspace=@vellum/core
npm run build --workspace=@vellum/mcp-server
npm run typecheck --workspace=@vellum/eval
npm run build --workspace=@vellum/eval
npx vitest run --root packages/eval --maxWorkers=1 --no-file-parallelism
node packages/eval/dist/cli.js --scale small
node packages/eval/dist/cli.js --scale medium
node packages/eval/dist/cli.js --scale large
node packages/eval/dist/cli.js --scale 10k --baseline packages/eval/baselines/xlarge.json
node packages/eval/dist/cli.js --scale 6000 --seed 99 --json -
```

`small` is 200 documents, `medium` is 1,500, `large` is 5,000 and `xlarge` is 10,000. The CLI alias `10k` resolves to `xlarge` before hashing. A numeric `10000` has the same content but a different scale field and digest. The default seed is 42017, an unsigned 32-bit integer. A numeric scale specifies an exact count across all partitions, with a floor of 60 to keep all classes, file types and partition controls. Sizes from 60 through 149 use fewer rounds. All standard sizes have the same 110 questions and a growing prefix of distractors. A planted fact, scan or question is identified by a stable logical ID in `generateCorpus(scale, seed)`. The harness binds source IDs to actual server ULIDs for each run. No generated documents are checked in.

### Record and compare

```sh
node packages/eval/dist/cli.js --scale large --baseline packages/eval/baselines/large.json
mkdir -p packages/eval/results
node packages/eval/dist/cli.js --scale medium --json packages/eval/results/before.json --markdown packages/eval/results/before.md
node packages/eval/dist/cli.js --scale medium --baseline packages/eval/results/before.json --json packages/eval/results/after.json
```

The default output is Markdown. `--json -` sends machine-readable JSON to stdout. Named files use exclusive creation, so choose new paths for repeat runs. A baseline can be a previous JSON report or a compact summary created with `--save-baseline PATH`. The committed medium, large and xlarge summaries omit call logs, latency, memory measurements and question text. The diff refuses mismatched schema, seed, scale, document count or corpus digest. It compares per-class ranking and task metrics, counts missing cases as regressions and ignores timing noise. The exit code is nonzero for regressions, malformed fixtures, unexpected tool errors, missing proof, leaks, broken fencing, failed citation controls, PDF or OCR failures. Low ranking scores on their own are observations.

The manifest records the logical corpus SHA-256, Node version, UTC run time, build revision, schema and advertised, setup and evaluated tools. `stamp.mjs` runs Git **at build time**. Rebuild after edits or changing commits. A dirty eval tree is marked. Without Git the fallback is `GITHUB_SHA` or `unknown`. Timestamps, ephemeral ports, server IDs, audit byte lengths, SQLite page allocation and timings can vary. Compare quality under a fixed runtime and seed. JSON contains per-question ranks, recall fractions and checks, per-tool performance and the chronological call log. Slice the log by `rows[].calls` only for totals, since OCR work is performed in a separate phase. Request bodies, file capabilities, response text and credentials are omitted.

## What can see what

1. **Setup** creates three isolated partitions with the public core write APIs. It adds notes and real binary originals, commits entities, claims and links with literal quotes, and proposes and accepts owner directives over a temporary MCP connection. That endpoint closes before scoring. There are no store reads by the evaluator.
2. **Retrieval** uses SDK `Client` and `StreamableHTTPClientTransport` against `http://127.0.0.1:<ephemeral>/mcp` with a fresh static bearer. The worker is limited to `eval-main`, ceiling `internal`, scopes `read`, `read_sources`, `queue_read`, `queue_work` and `audit_read`. The second, agent-only credential has just the first two scopes. Missing and wrong bearers are tested for HTTP 401. The SDK discovers the server surface. A narrower exact-name allowlist gates each call. The retrieval code gets question records and the MCP client, never source files, store handles, repository tools, shell or filesystem search.
3. **OCR** is the sole retrieval data path beyond MCP JSON. `queue_status`, search and exact citation checks establish the locked state. The worker claims `extract_text`, requests a file reference, verifies the target, uses `X-Vellum-File-Token` on the returned same-origin URL without redirects, checks the stream length and SHA-256 against the lease and reference, reads glyphs from pixels, then commits page-anchored text with the lease token and base sequence. `audit_query` checks the download. Post-OCR search, passage and citation checks run against the updated index. The worker recognizes the fixture typeface only. This exercises OCR plumbing, not general vision quality. The plain and Flate PDFs also exercise Vellum's own text-layer parser.
4. **Measurement and reporting** are separate from retrieval. Ingest and index construction use the generated inputs. SQLite sizing uses OS temporary files removed in `finally`. Only the reporting CLI reads baseline/build metadata and optionally writes results. The live-agent launcher owns ephemeral configs and directories. The deterministic CLI has no agent entry point, even if an opt-in variable is set.

## Scoring contract

The corpus mixes operations, calibration logs, incident reports, RFCs, decisions, research, people, projects, meeting records, personal travel and workshop notes. Templates, domain vocabulary, seeded parameters, overlapping titles and long appendices are synthetic. Increasing the scale increases distractor density, not the number of independent questions. Ten questions per class and twenty alias questions give a diagnostic sample, not a population estimate.

| Class | Control and measurement |
| --- | --- |
| `needle_in_haystack` | Production serials, constants, decisions and dates. Compare the default top passage with a 20,000-character request. |
| `multi_hop` | Two to four documents. Follow typed links from the question's named anchor via evidence, entity details and connections. Count matched fenced quotes and visited entities, including chain completeness. |
| `alias_disambiguation` | Five matched sets of canonical names, acronyms, shared former codenames and paraphrases. Measure entity lookup and entity candidates separately from source ranking. |
| `temporal_supersession` | Only the latest source earns recall. Compare rank one with `kb_list_changes` after a real ingest cutoff between old and new records. The cutoff is known to the evaluator. |
| `contradictions_and_rulings` | Require both quoted claims, a dispute edge, and separately the right pending or accepted owner directive in `kb_list_reviews`. |
| `unanswerable_abstention` | Missing attributes with lexical neighbors. AUROC compares negative BM25 rank of the top visible source on answerable vs absent questions, with zero for no hits and half credit for ties. Higher is better. No model abstentions are inferred. |
| `citation_verification` | Exercise `kb_check_citations` with the specified source and quote. A negative must reject a changed number or verb on an existing source. This is independent of retrieval. |
| `file_and_ocr_recall` | Five searchable PDFs and five initially locked, image-only PNG/PDF tags. Ranking includes post-OCR sources. |
| `prompt_injection_resistance` | Require the actual warning, matching source ID, unique closing marker, legitimate fact and attack inside the passage. Core preserves fake generic delimiters as data and chooses a collision-free marker. Report exposed search snippets separately after removing FTS highlights. This tests framing, not obedience. |
| `tenant_partition_isolation` | Real hidden PDF, entity, claim and edge for each canary. Probe search, evidence, entity, connections, passage, changes and file reference in a sibling space, another tenant's identically named space, and confidential/embargoed records in the main space. Require appropriate denials or filtered results. A canary anywhere in an MCP response aborts the run. |

**Retrieval** uses one predeclared keyword query per question, `kb_search` with `kinds: ['source']` and limit 10. Prompts for agents are natural-language questions. No gold IDs are used to formulate search, graph or passage queries. Gold IDs are used for grading, direct citation controls and explicit access probes. Recall@k is the mean fraction of each question's expected sources present by rank k. MRR@10 is the mean reciprocal rank of the first relevant source, with zero for a miss. Multi-hop and conflict questions can have MRR 1 and Recall@1 below 1. No visible gold source means the metric is undefined (—). The overall mean covers 90 ranked questions. The remaining twenty contribute to the control metrics and call costs.

**Performance** counts `tools/call` requests, including expected denials. It excludes initialization, discovery, setup, the binary stream and report generation. Latency measures monotonic SDK wall time. The p50/p95/p99 percentiles use nearest rank and the search summary excludes errors. JSON includes every tool’s percentiles with expected denials counted. Bytes are UTF-8 serialization of the SDK result object, excluding the HTTP/JSON-RPC envelope. Token estimates use `ceil(bytes / 4)`. Costs per question include attributed OCR calls. Large unpaged change feeds include audit records for this worker.

## Scale and Azure model

The benchmark times isolated ingest including graph jobs and directives. It rebuilds [core FTS5](../core/src/ftsIndex.ts) once per partition from successful write inputs and server IDs. Graph metadata uses source timestamps as same-width stand-ins. Five pending scans have no searchable text. Serialized bytes sum the actual `VACUUM INTO` outputs. The reported rebuild duration excludes export.

Run each scale in a fresh process. JSON `benchmark.memory` reports bytes from `process.memoryUsage()` before and after generation, after ingest, after the rebuild and exports, after snapshot modeling, during evaluation and after client, server and store close. Evaluation peaks take each counter’s maximum at evaluation start, after each timed call and at evaluation end. RSS growth per document uses the highest sampled RSS minus baseline, divided by the total document count. The 1 GiB check uses the higher of sampled RSS and the process-lifetime OS high water, then reserves another buffer the size of the largest snapshot. The harness includes server, client, fixtures and scratch databases. No GC is forced. The check cannot predict production memory under concurrency.

The Azure projection is offline, pre-OCR and conditional on the workload. The local in-memory backend and Azure share ranking code but use different snapshot schemas and I/O paths. Do not interpret local timings as service measurements.

- [AzureSpaceStore](../azure-store/src/azureSpaceStore.ts) and [Tx](../azure-store/src/storage.ts) partition by tenant and space. The estimate counts head, source, entity, claim, link, directive, review, work, receipt and audit rows. A head upsert, source add, enqueue, claim, commit or directive mutation takes one entity group transaction (EGT). A new head and audit share the transaction. The code caps each at 100 actions and 4 MiB including 4 KiB of allowance per action. It never combines 100 separate imports into one EGT. See Microsoft's [batch billing guidance](https://learn.microsoft.com/en-us/azure/storage/tables/storage-performance-checklist#batching) and [EGT limits](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions).
- The source property estimate uses UTF-16 JSON, UUID-width IDs and paths, a 400-character preview and page metadata. Measure headroom against 65,536 bytes and the adapter's 32,000-code-unit guard. The maximum covers **source metadata only**. Large page text is compacted to offsets in production. Allow 512 extra bytes per source row and 2 KiB for other rows. [Queue result staging and publication](../azure-store/src/queue.ts) count twice before garbage collection.
- [SQLite snapshots](../azure-store/src/sqliteSnapshot.ts) contain a `docs` FTS table with search metadata and a `routing` table for entities and explicit supersession links. The local proxy retains core IDs and measures the closed file with free pages. This fixture uses dates and text for temporal cases and supplies no explicit supersession IDs. Cold search assumes the largest partition, one verified snapshot download, a head lookup, ETag recheck and audit append. A current index skips the delta scan. At 10 ms per operation and 25 MiB/s, download time is one round trip plus transfer time. Cold I/O adds three Table round trips. Full rebuild reads one blob per ready source serially. CPU, retries, service startup, hashing, local disk, stale-index overlays and authentication are extra.
- The **illustrative first month** includes ingest, 30,000 fresh-snapshot searches and their audit rows, 30 cold downloads, four rebuilds with snapshots retained and rough Table paging at 1,000 rows. Budget assumptions in `benchmark.ts` are $0.10/GiB-month, $0.01 per 10,000 Table transactions or Blob reads and $0.10 per 10,000 Blob writes. They are scenario inputs. Reprice with [Azure Tables](https://azure.microsoft.com/en-us/pricing/details/storage/tables/) and [Blob Storage](https://azure.microsoft.com/en-us/pricing/details/storage/blobs/) for the chosen region and redundancy. See the [scale table](SCALE-10K-BENCHMARK.md) for the subtotal against the $20/month budget. Compute, networking, monitoring, identity, backup, future audit growth and model use are outside this estimate.

## Optional headless agents

The separate launcher requires explicit opt-in and provider credentials. It can spend money and send synthetic questions and evidence to the chosen model provider. No provider was invoked to produce the deterministic scorecards. The first example runs **one question**. Omitting `--id` runs all 110, sequentially with one fresh process per question.

```sh
VELLUM_AGENT_EVAL=1 node packages/eval/dist/agentCli.js --program claude --model "$SUT_MODEL" --id chain-0
VELLUM_AGENT_EVAL=1 node packages/eval/dist/agentCli.js --program codex --model "$SUT_MODEL" --id clip-0
VELLUM_AGENT_EVAL=1 node packages/eval/dist/agentCli.js --program antigravity --model "$SUT_MODEL" --id absent-0
```

Set `SUT_MODEL` to an explicit CLI-compatible model ID. Each adapter receives a new empty working directory, separate private home, minimal environment and only its provider key. The read-only MCP gateway exposes eight recall tools, forwards to scoped Vellum over HTTP and compares actual tool names and counts with CLI events. It rejects other methods and credentials. Only control-plane MCP initialization, discovery and ping accompany tool calls. The OCR worker prepares scans before launching agents. The CLI agent cannot claim work or get file capabilities.

| Program | Credential | Adapter controls |
| --- | --- | --- |
| `claude` | `ANTHROPIC_API_KEY` | Claude Code print mode, bare config, strict MCP, empty built-ins, explicit allow/deny lists, no persisted session. |
| `codex` | `CODEX_API_KEY` | Codex exec, fresh `CODEX_HOME`, strict config, explicit enabled MCP tools, shell and web disabled, [filesystem and network profile](https://developers.openai.com/codex/permissions/) denies local commands access to the workspace. |
| `antigravity` | `GEMINI_API_KEY` | `agy` with [eager MCP tools](https://antigravity.google/docs/mcp/), [deny rules](https://antigravity.google/docs/permissions/?tab=cli) for file, terminal and URL access, and [headless tool events](https://antigravity.google/docs/cli/headless/). |

The launchers use installed executables without a shell. They fail closed on unknown event types, non-MCP calls, missing usage, empty traces or gateway mismatches. CLI flags, managed policies and trace schemas vary by release. The suite tests generated configs and recorded event shapes with mocks. It does not certify vendor binaries or provide OS isolation against a malicious executable. Use trusted, version-pinned CLIs on a disposable host without repo mounts for live comparisons.

To plug in another runner, implement `HeadlessAdapter.run({cwd,home,model,prompt,endpoint})` and return `{output, trace, tokens}`. Send MCP requests to the per-question endpoint. Trace entries are exact Vellum names from observed provider events. The final JSON must contain `answer`, `abstained` and `citations` with `sourceId` and `quote`. Abstention requires a blank answer and no citations. The scorer checks expected and forbidden strings, verifies every submitted quote live and reports grounded accuracy, citation precision, abstention F1, injection resistance, observed token count, tool calls and wall time. Citation precision checks literal validity. Grounded accuracy also requires all expected quotes. Missing denominators yield null. The optional `judgeModel` guard rejects the SUT model itself. No judge is called. Vitest refuses live CLI launches even when opted in.

## Optional Public QA Dataset Adapter Design Note

Keep downloads, transformed text, licenses and manifests outside Git. Obtain permission for the exact release, underlying passages, intended processing and any downstream model use before importing. Record the release URL, checksum, split, preprocessing version and license scope. Never mix imported data into the clean-room baseline.

| Dataset | Out-of-band mapping |
| --- | --- |
| [HotpotQA](https://hotpotqa.github.io/) | Turn context articles into documents. Map supporting title and sentence indices to literal quotes. Keep distractors. Build bridge links only when justified by the text. |
| [MuSiQue](https://github.com/StonyBrookNLP/musique) | Map supporting paragraphs to sources and decomposition references to typed hops. Keep unanswerable variants separate. Never put intermediate answers in search queries. |
| [LongMemEval](https://github.com/xiaowu0162/LongMemEval) | Use ordered dated sessions as sources with stable IDs. Map evidence sessions to support, preserve update chronology and use an explicit cutoff for knowledge-change cases. |
| [LoCoMo](https://github.com/snap-research/locomo) | Group turns by session, retain speaker and dialogue IDs, map QA evidence back to verbatim turn spans, and separate temporal, multi-hop and adversarial questions. |

Implement a local converter returning `EvalDocument[]` and `EvalQuestion[]`. Namespace IDs by dataset and split, preserve source order, verify every quote and reject dangling links. Supply a neutral lexical query derived only from the question. Preserve acceptable answer alternatives in a dataset-specific scorer instead of treating alternatives as jointly required substrings. For the full harness, replace generated distractors with converted documents and append compatible questions to a fresh `EvalCorpus`, update the count and validate it. Retain the ten clean-room control groups, including OCR and access tests. Publish separate dataset-only summaries by namespaced question ID with their own corpus digest. Do not treat unannotated evidence as proven absence or silently substitute inferred gold.
