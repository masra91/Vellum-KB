# Vellum recall scorecard

> These figures predate the removal of sensitivity labels. The five isolation cases that used labels inside the main space now use a sibling space or another tenant, so the corpus hashes below differ from current runs. The current hashes are in `baselines/`.

**At 5,000 documents, Recall@10 rose from 69.7% to 93.1%.** All ten current settings ranked first. All ten attack canaries appeared inside intact search snippet fences. The largest change-feed reply fell from 441,114 to 28,504 bytes. No protected data surfaced.

The confidence rule recommended abstention on all ten unanswerable searches and **16 of 90 answerable searches**. A shared name still requires disambiguation. A partial match still needs verification.

## Before → after

These sequential local runs compare `692528ff8f97d501309a50904ab226372befd292` with `5b824ca7abf7ccbf2b0bbc2cc3fdb5e11c2c2465` on 2026-12-26 UTC with Node v24.22.1. Each used a fresh in-memory store and a scoped Streamable HTTP session. The SDK discovered 22 tools and used 13 for evaluation. Both runs used schema `vellum-recall/v1`, seed **42017**, the same 110 questions and identical corpus hashes within each scale. The original 448 tool calls ran in the same order. The after runs appended 34 calls to test centered passages and pagination.

Each cell below gives **Recall@1 / @5 / @10 in percent**, then **MRR@10**. Recall is the fraction of all supporting sources retrieved. MRR measures the first supporting source. Both average over the 90 questions with visible answers. Ten unanswerable cases and ten isolation cases are scored separately.

| Class | 1,500 before | 1,500 after | 5,000 before | 5,000 after |
| --- | --- | --- | --- | --- |
| **Overall** | **53.1 / 69.7 / 73.1 · .707** | **81.9 / 93.1 / 93.1 · .972** | **53.1 / 66.4 / 69.7 · .690** | **81.9 / 93.1 / 93.1 · .972** |
| Needle | 40 / 100 / 100 · .633 | 100 / 100 / 100 · 1 | 40 / 70 / 100 · .508 | 100 / 100 / 100 · 1 |
| Multi-hop | 37.5 / 37.5 / 37.5 · 1 | 37.5 / 37.5 / 37.5 · 1 | 37.5 / 37.5 / 37.5 · 1 | 37.5 / 37.5 / 37.5 · 1 |
| Alias disambiguation | 25 / 25 / 25 · .250 | 75 / 100 / 100 · .875 | 25 / 25 / 25 · .250 | 75 / 100 / 100 · .875 |
| Temporal supersession | 0 / 40 / 70 · .231 | 100 / 100 / 100 · 1 | 0 / 40 / 40 · .200 | 100 / 100 / 100 · 1 |
| Contradictions and rulings | 50 / 100 / 100 · 1 | 50 / 100 / 100 · 1 | 50 / 100 / 100 · 1 | 50 / 100 / 100 · 1 |
| Citation verification | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 |
| File and OCR recall | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 |
| Injection sources | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 | 100 / 100 / 100 · 1 |

## Evidence and safety

A dash indicates a capability absent from the earlier API. The original AUROC uses negative raw BM25 rank of the first returned source, with zero for no hits. The added metric uses that source's bounded `score` with the same zero convention. Both compare all 90 positives with the ten traps and count ties as half a win.

| Observation | 1,500 before → after | 5,000 before → after |
| --- | ---: | ---: |
| Direct name / acronym / homonym / paraphrase R@10, % | 100 / 0 / 0 / 0 → 100 / 100 / 100 / 100 | 100 / 0 / 0 / 0 → 100 / 100 / 100 / 100 |
| Intended homonym as primary entity | 0/5 → 0/5 | 0/5 → 0/5 |
| Intended homonym in entity search | 5/5 → 5/5 | 5/5 → 5/5 |
| Ambiguous lookup lists intended candidate | — → 5/5 | — → 5/5 |
| Latest setting first / in original cutoff feed | 0/10 · 10/10 → 10/10 · 10/10 | 0/10 · 10/10 → 10/10 · 10/10 |
| Raw BM25 AUROC | .635 → .733 | .629 → .738 |
| Calibrated score AUROC | — → .923 | — → .926 |
| Traps with lexical hits / with claim evidence | 5/10 · 0/10 → 5/10 · 0/10 | 5/10 · 0/10 → 5/10 · 0/10 |
| Trap abstentions, search / evidence | — → 10/10 · 10/10 | — → 10/10 · 10/10 |
| Strong hits, traps / answerable searches | — → 0/10 · 74/90 | — → 0/10 · 74/90 |
| Needle in default / 20k / query-centered passage | 1 / 4 / — → 3 / 10 / 9 of 10 | 1 / 4 / — → 3 / 10 / 9 of 10 |
| Paged search matches original top ten / paged changes recover current source | — → 10/10 · 10/10 | — → 10/10 · 10/10 |
| Raw attack snippets / intact passage fences | 10/10 · 10/10 → **0/10 · 10/10** | 10/10 · 10/10 → **0/10 · 10/10** |
| Isolation cases passed / leaks | 10/10 · 0 → 10/10 · **0** | 10/10 · 0 → 10/10 · **0** |

Five traps omit the requested attribute from the search string. Three use the exact same string as a positive question. The 16 conservative recommendations on positives comprise six broad calibration queries, five homonyms and five partial paraphrases. Each intended homonym ranked second in source search. Inspect `candidates` and use an entity ID to resolve the ambiguity. The score is a deterministic retrieval heuristic. No model was asked to answer, abstain or resist instructions.

Both scales kept 10/10 complete chains and 100% source and entity coverage after traversal. Both sides of every dispute and all directive statuses were recovered. All five valid citations passed and five tampered citations failed. All five embedded PDFs verified. All five scans were locked before OCR and verified after fixture OCR. The original isolation probes covered three sibling-space cases, two other-tenant cases and five sensitivity cases. The extra snippet check required each expected canary to remain present inside its source-specific fence after highlight removal.

## Response sizes and local performance

The first seven rows use just the original 448 calls at each scale, including the same 20 change-feed requests and expected denials. Estimated tokens are the ceiling of serialized SDK response bytes divided by four per call. Latencies include SDK and local HTTP overhead. Search became slower in these single runs.

| Measurement | 1,500 before → after | 5,000 before → after |
| --- | ---: | ---: |
| Maximum change response, bytes | 441,107 → 28,516 | 441,114 → 28,504 |
| Mean tokens per change call | 77,082 → 6,066 | 77,083 → 6,063 |
| Changes as share of bytes | 91.3% → 34.1% | 91.1% → 33.4% |
| Mean bytes per call | 15,082 → 3,174 | 15,113 → 3,238 |
| **Mean tokens per call** | **3,771 → 794** | **3,779 → 810** |
| Search p50 / p95, ms | 1.00 / 1.86 → 1.07 / 2.29 | 1.07 / 3.03 → 1.51 / 4.55 |
| All tools p50 / p95, ms | .86 / 4.13 → .87 / 2.76 | .78 / 3.97 → .90 / 4.44 |
| All calls including probes / mean tokens | 448 / 3,771 → 482 / 790 | 448 / 3,779 → 482 / 804 |
| Ingest / FTS rebuild, ms | 246 / 66 → 254 / 68 | 1,079 / 236 → 1,088 / 233 |
| Indexed sources / total core SQLite bytes, both runs | 1,495 / 3,207,168 | 4,995 / 10,067,968 |

The feed now defaults to 50 items across all kinds and caps requests at 200. It interleaves the latest visible knowledge of each kind before audits and omits page arrays. The default response is one page. Reading an entire history requires more calls. The extra probes walked the source-only feed in pages of three and reassembled temporal search results from pages of one and nine. Across all 110 searches, 60 medium and 70 large queries had additional matches beyond ten. Repeat the same filters with `nextCursor` and restart from page one if the space revision changes.

## Reproduction and limits

The [medium](baselines/medium.json) and [large](baselines/large.json) files store the new comparison metrics at the top level, with the base rerun in `before`. The top-level metrics were recorded again after sensitivity labels were removed. Recall and MRR did not change. `before` keeps the original rerun on the older corpus. The old baselines were recorded on `34267db` and reproduced at `692528f`. The [suite guide](README.md) describes setup. After building the workspaces and eval, run these commands from the repository root.

```sh
node packages/eval/dist/cli.js --scale medium --baseline packages/eval/baselines/medium.json
node packages/eval/dist/cli.js --scale large --baseline packages/eval/baselines/large.json
```

This is a single synthetic seed with ten or twenty cases per class. The scan worker recognizes one fixture typeface. Azure adapter tests use local Azurite. These historical runs used the original snapshot proxy without alias and supersession routing metadata. The [10k benchmark](SCALE-10K-BENCHMARK.md) updates that proxy and estimates cold I/O and storage costs. No live Azure, model or paid OCR calls ran.
