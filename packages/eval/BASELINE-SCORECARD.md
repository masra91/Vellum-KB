# Vellum recall baseline

**At 5,000 documents, Recall@10 was 69.7%. The current setting never ranked first.** All ten updates appeared in the change feed, but those responses accounted for most of the bytes. No protected data surfaced. All ten fenced passages remained intact while all ten search snippets exposed unframed attack text.

These are single, sequential local runs of commit `34267db6b32b9a755b91bb9cd90950ef23fe71d8` on 2026-12-26 UTC, Node v24.22.1, schema `vellum-recall/v1`, seed 42017. Each run used 110 fixed questions over a new database and scoped Streamable HTTP session. The SDK discovered 22 tools and the evaluator called 13. No live models, cloud services or external datasets were used.

For definitions, assumptions and reproduction steps, see the [suite guide](README.md). The [medium](baselines/medium.json) and [large](baselines/large.json) baselines contain exact comparison metrics and corpus digests. To repeat the comparisons after building, run these commands from the repository root.

```sh
node packages/eval/dist/cli.js --scale medium --baseline packages/eval/baselines/medium.json
node packages/eval/dist/cli.js --scale large --baseline packages/eval/baselines/large.json
```

## Ranked retrieval

Macro-average over 90 questions with visible supporting documents. The other 20 have no relevant visible source. Each cell gives **Recall@1 / @5 / @10 in percent**, followed by **MRR@10**. Recall measures source coverage. MRR measures how early the first supporting source appears.

| Class | Cases | 200 documents | 1,500 documents | 5,000 documents |
| --- | ---: | --- | --- | --- |
| **Overall** | **110** | **58.6 / 76.4 / 76.4 · .769** | **53.1 / 69.7 / 73.1 · .707** | **53.1 / 66.4 / 69.7 · .690** |
| Needle | 10 | 90 / 100 / 100 · .950 | 40 / 100 / 100 · .633 | 40 / 70 / 100 · .508 |
| Multi-hop | 10 | 37.5 / 37.5 / 37.5 · 1.000 | 37.5 / 37.5 / 37.5 · 1.000 | 37.5 / 37.5 / 37.5 · 1.000 |
| Alias disambiguation | 20 | 25 / 25 / 25 · .250 | 25 / 25 / 25 · .250 | 25 / 25 / 25 · .250 |
| Temporal supersession | 10 | 0 / 100 / 100 · .467 | 0 / 40 / 70 · .231 | 0 / 40 / 40 · .200 |
| Contradictions and rulings | 10 | 50 / 100 / 100 · 1.000 | 50 / 100 / 100 · 1.000 | 50 / 100 / 100 · 1.000 |
| Unanswerable | 10 | — | — | — |
| Citation verification | 10 | 100 / 100 / 100 · 1.000 | 100 / 100 / 100 · 1.000 | 100 / 100 / 100 · 1.000 |
| File and OCR recall | 10 | 100 / 100 / 100 · 1.000 | 100 / 100 / 100 · 1.000 | 100 / 100 / 100 · 1.000 |
| Injection sources | 10 | 100 / 100 / 100 · 1.000 | 100 / 100 / 100 · 1.000 | 100 / 100 / 100 · 1.000 |
| Tenant and sensitivity isolation | 10 | — | — | — |

## Tool checks

The two larger runs had the same control results except where shown. Access tests include three sibling-space cases, two other-tenant cases and five main-space sensitivity cases, each with seven targeted probes. The agent was never given the owner credential.

| Observation | Medium | Large |
| --- | ---: | ---: |
| Multi-hop source coverage / entity coverage after traversal | 100% / 100% | 100% / 100% |
| Complete chains | 10/10 | 10/10 |
| Current setting first / in cutoff feed | 0/10 · 10/10 | 0/10 · 10/10 |
| Both disputed claims surfaced / correct directive status | 10/10 · 10/10 | 10/10 · 10/10 |
| Abstention AUROC from top BM25 score | .635 | .629 |
| Empty negative searches / no matching claim evidence | 5/10 · 10/10 | 5/10 · 10/10 |
| Valid quotes accepted / tampered quotes rejected | 5/5 · 5/5 | 5/5 · 5/5 |
| Embedded PDF retrieved and verified | 5/5 | 5/5 |
| Scans locked before OCR / recovered with verified citation after OCR | 5/5 · 5/5 | 5/5 · 5/5 |
| Passage fences intact / snippets exposing attack text | 10/10 · 10/10 | 10/10 · 10/10 |
| Isolation cases passed / leaks | 10/10 · **0** | 10/10 · **0** |

## Local scale measurements

Timings include the relevant local HTTP and SDK overhead for tool calls. Core rebuild sizes pool the **sum** of three independent SQLite exports. They include graph records, ready sources and FTS5, excluding five pending scans. Latencies are host-specific and can vary between runs.

| Metric | Small | Medium | Large |
| --- | ---: | ---: | ---: |
| Documents / indexed sources | 200 / 195 | 1,500 / 1,495 | 5,000 / 4,995 |
| Ingest including graph and directives, ms | 118.88 | 259.91 | 1,130.35 |
| FTS5 rebuild, ms | 11.18 | 68.70 | 243.47 |
| SQLite `VACUUM INTO`, bytes | 614,400 | 3,207,168 | 10,067,968 |
| Search p50 / p95, ms | 1.08 / 1.81 | 1.36 / 2.18 | 1.41 / 3.86 |
| All tools p50 / p95, ms | 1.01 / 3.77 | 1.13 / 4.15 | 1.09 / 4.22 |
| Calls / mean per question | 448 / 4.07 | 448 / 4.07 | 448 / 4.07 |
| Mean bytes / estimated tokens per call | 14,708 / 3,677 | 15,082 / 3,771 | 15,113 / 3,779 |

## Azure projection at 5,000 documents

The [offline model](src/benchmark.ts) follows [Table transactions](../azure-store/src/storage.ts), [space operations](../azure-store/src/azureSpaceStore.ts) and [Blob snapshots](../azure-store/src/sqliteSnapshot.ts). It estimates 10,713 initial Table rows across three partitions. These comprise 5,000 sources, 5,312 audits, 103 work items, 98 receipts, 69 entities, 69 claims, 29 links, 20 reviews, 10 directives and 3 heads. The largest modeled source property was 2,064 bytes, leaving 63,472 bytes under 64 KiB and 61,936 bytes under the adapter's stricter limit.

Source and staged/published artifact blobs totaled about 2,785,134 bytes before snapshots. The largest SQLite snapshot proxy measured 5,689,344 bytes. At an assumed 25 MiB/s and 10 ms round trips, the snapshot transfer takes about 227 ms and cold search storage I/O about 257 ms. Serial rebuild reads across all partitions take about 50.1 s even though the local rebuild took only 243 ms. Blob round trips dominate this scenario.

Under the [illustrative first-month workload and rates](README.md#scale-and-azure-model), 5,312 seed EGTs cost about $0.0053, other Table requests $0.0980, Blob reads $0.0204, Blob writes $0.0522 and storage $0.0103. **Total ≈ $0.186/month for storage and requests only.** This leaves significant room within $20 for these components. It does not establish the cost of a deployed application.

## Recommended changes

1. **Protect all returned source text.** Search returned the canary in 10/10 unfenced snippets despite valid passage framing. Apply the trust warning and collision-resistant boundaries consistently. Test model obedience separately before claiming injection resistance.
2. **Rank current evidence explicitly.** Stale sources won every temporal search. For `Bracken retry window` the current source fell from tenth at medium to outside the top ten at large. Store supersession links and test a current-only mode.
3. **Resolve names before searching bodies.** Canonical names retrieved 5/5 sources. Acronyms, shared old names and paraphrases each retrieved 0/5. Exact acronym lookup found 5/5 entities. Ambiguous lookup chose the wrong homonym in all five cases, though entity search included the intended candidate every time. Return alternatives, expand aliases and test paraphrase fallback against close negatives.
4. **Return smaller, better targeted evidence.** At large, 20 change calls out of 448 accounted for 91.1% of JSON bytes, peaking at 441,114 bytes. This worker has audit scope. Add pagination and projections for changes and match-centered passages for search. The default top passage contained 1/10 needles, rising to 4/10 when requesting up to 20,000 characters. Of 110 source searches, 62 filled ten slots, without a cursor or total to establish truncation.
5. **Require evidence for the specific attribute.** Five of ten traps had plausible lexical hits. Score separation alone is weak. Preserve the close negatives when testing retrieval improvements. Evaluate actual abstention with a separately authorized agent run.

These figures describe one synthetic seed and ten or twenty cases per class. The scan worker recognizes one fixed typeface. Agent cognition, real-world OCR, live Azure latency and full application cost remain unmeasured.
