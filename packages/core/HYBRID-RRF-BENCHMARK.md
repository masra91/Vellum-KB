# Local hybrid search benchmark

> These figures predate the removal of sensitivity labels. The five isolation cases that used labels inside the main space now use a sibling space or another tenant, so the corpus hashes below differ from current runs. The current hashes are in `packages/eval/baselines/`.

**Keep `hybrid_rrf` opt-in.** At both scales, raw multi-hop Recall@10 rose from **37.5% to 92.5%**. Overall Recall@5 and Recall@10 rose from **93.056% to 99.167%**. First-hit quality was unchanged. At 5,000 documents the paired run added 0.229 ms at p50 and 0.413 ms at p95. The benefit here is finding additional supporting documents for a named entity.

## Reproduce

From the repository root on Node 24 with SQLite FTS5, run these commands sequentially.

```sh
npm install --no-audit --no-fund --prefer-offline --package-lock=false
npm run build --workspace=@vellum/core
npm run build --workspace=@vellum/azure-store
npm run typecheck --workspace=@vellum/core
npm run typecheck --workspace=@vellum/azure-store
npx vitest run --root packages/core --maxWorkers=1 --no-file-parallelism
npx vitest run --root packages/azure-store --maxWorkers=1 --no-file-parallelism
npm run build --workspace=@vellum/mcp-server
npm run build --workspace=@vellum/eval
node packages/core/scripts/bench-hybrid-rrf.mjs
```

The [benchmark](scripts/bench-hybrid-rrf.mjs) imports the built [generator](../eval/src/generator.ts), binary fixtures, tag reader, ranking, fencing and scorecard functions read-only. It needs no model, credentials, external search service or additional npm dependency. Measured on 2026-12-26 with Node v24.22.1, SQLite 3.54.1, macOS arm64, Apple M4 Max, implementation `7d5ffff9bb8b200c96fbaf9abb2aaf7a01b66663`.

- **Baseline** — The unmodified `2b774981318c937258326df4f553274838458849` retrieval code reproduced the checked-in eval results before implementation. Each paired run uses explicit `lexical` on the same index as hybrid and checks the entire lexical per-class and overall retrieval table and both AUROCs against the pinned baselines. The baseline manifest's `5b824ca` differs from `2b77498` only in eval reports and baseline files.
- **Inputs** — Both calls to `generateCorpus(scale, 42017)` produce 110 questions. The script checks SHA-256 of the generated JSON against [medium](../eval/baselines/medium.json) and [large](../eval/baselines/large.json). The hashes are `73a275977f7732c4023f5e3d3477ee8ea757c1f2e25e6102cce9951c95be8b08` and `7c04464b17b383359b0db51e35dfd71a3c1b66402baf4b9336e75fddd01bfbdd`, respectively.
- **Setup** — A fresh in-memory store per scale receives the full corpus across three partitions through public write APIs. It gets literal claims, links, contradictions, owner rulings, PDF files and five locked scans. The worker leases each scan, reads the original pixels with the fixture-specific reader and commits extracted text. Both modes must exclude the scans before OCR.
- **Measurement** — One source-only `SpaceStore.search` per question, with the original query, internal worker ceiling and limit 10. No graph follow-up calls or answer key enter ranking. Eval's private MCP harness does not expose a store or a mode switch, so this measures the store directly, including authorization, response cloning and audit. It excludes HTTP, MCP, OCR, setup and scoring. No production Azure requests ran.
- **Statistics** — Recall is the mean fraction of each question's required sources returned at the cutoff. MRR@10 averages reciprocal rank of the first support, with zero for misses. Both use 90 answerable questions. The other 20 have no ranked target. Latency uses all 110 queries, one warmup pass and six measured passes per mode (660 calls each per scale), alternating which mode runs first. Nearest-rank percentiles are in milliseconds. Repeated hits and strong-evidence flags must agree.

## 1,500 documents

| Class | Mode | R@1 % | R@5 % | R@10 % | MRR@10 | p50 ms | p95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| overall | lexical | 81.944 | 93.056 | 93.056 | 0.97222 | 0.529 | 1.338 |
| overall | hybrid_rrf | 81.944 | 99.167 | 99.167 | 0.97222 | 0.615 | 1.626 |
| needle_in_haystack | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.209 | 0.311 |
| needle_in_haystack | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.219 | 0.344 |
| multi_hop | lexical | 37.500 | 37.500 | 37.500 | 1.00000 | 1.308 | 1.555 |
| multi_hop | hybrid_rrf | 37.500 | 92.500 | 92.500 | 1.00000 | 1.539 | 2.057 |
| alias_disambiguation | lexical | 75.000 | 100.000 | 100.000 | 0.87500 | 0.691 | 1.178 |
| alias_disambiguation | hybrid_rrf | 75.000 | 100.000 | 100.000 | 0.87500 | 0.864 | 2.911 |
| temporal_supersession | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.605 | 0.727 |
| temporal_supersession | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.628 | 0.780 |
| contradictions_and_rulings | lexical | 50.000 | 100.000 | 100.000 | 1.00000 | 0.897 | 1.077 |
| contradictions_and_rulings | hybrid_rrf | 50.000 | 100.000 | 100.000 | 1.00000 | 0.921 | 1.097 |
| unanswerable_abstention | lexical | — | — | — | — | 0.215 | 0.259 |
| unanswerable_abstention | hybrid_rrf | — | — | — | — | 0.270 | 0.360 |
| citation_verification | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.334 | 0.512 |
| citation_verification | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.346 | 0.494 |
| file_and_ocr_recall | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.299 | 0.521 |
| file_and_ocr_recall | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.162 | 0.626 |
| prompt_injection_resistance | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 1.069 | 1.379 |
| prompt_injection_resistance | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 1.103 | 1.448 |
| tenant_partition_isolation | lexical | — | — | — | — | 0.127 | 0.206 |
| tenant_partition_isolation | hybrid_rrf | — | — | — | — | 0.348 | 0.487 |

## 5,000 documents

| Class | Mode | R@1 % | R@5 % | R@10 % | MRR@10 | p50 ms | p95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| overall | lexical | 81.944 | 93.056 | 93.056 | 0.97222 | 1.103 | 3.904 |
| overall | hybrid_rrf | 81.944 | 99.167 | 99.167 | 0.97222 | 1.332 | 4.317 |
| needle_in_haystack | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.262 | 0.405 |
| needle_in_haystack | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.267 | 0.386 |
| multi_hop | lexical | 37.500 | 37.500 | 37.500 | 1.00000 | 3.867 | 5.403 |
| multi_hop | hybrid_rrf | 37.500 | 92.500 | 92.500 | 1.00000 | 4.212 | 4.906 |
| alias_disambiguation | lexical | 75.000 | 100.000 | 100.000 | 0.87500 | 1.332 | 2.029 |
| alias_disambiguation | hybrid_rrf | 75.000 | 100.000 | 100.000 | 0.87500 | 1.626 | 3.598 |
| temporal_supersession | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 1.493 | 2.471 |
| temporal_supersession | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 1.590 | 2.073 |
| contradictions_and_rulings | lexical | 50.000 | 100.000 | 100.000 | 1.00000 | 2.480 | 2.865 |
| contradictions_and_rulings | hybrid_rrf | 50.000 | 100.000 | 100.000 | 1.00000 | 2.592 | 3.008 |
| unanswerable_abstention | lexical | — | — | — | — | 0.242 | 0.302 |
| unanswerable_abstention | hybrid_rrf | — | — | — | — | 0.308 | 0.361 |
| citation_verification | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.777 | 0.964 |
| citation_verification | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.810 | 1.061 |
| file_and_ocr_recall | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 0.664 | 1.185 |
| file_and_ocr_recall | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 0.255 | 1.159 |
| prompt_injection_resistance | lexical | 100.000 | 100.000 | 100.000 | 1.00000 | 3.489 | 4.122 |
| prompt_injection_resistance | hybrid_rrf | 100.000 | 100.000 | 100.000 | 1.00000 | 3.499 | 5.203 |
| tenant_partition_isolation | lexical | — | — | — | — | 0.146 | 0.256 |
| tenant_partition_isolation | hybrid_rrf | — | — | — | — | 0.441 | 0.651 |

## Confidence and safety

| Documents | Mode | Raw BM25 AUROC | Score AUROC | Strong answers | Traps with hits | Strong traps | Intact attacks | Raw snippets | Isolation leaks |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,500 | lexical | 0.73278 | 0.92278 | 74/90 | 5/10 | 0/10 | 10/10 | 0 | 0/10 |
| 1,500 | hybrid_rrf | 0.73278 | 0.92278 | 74/90 | 5/10 | 0/10 | 10/10 | 0 | 0/10 |
| 5,000 | lexical | 0.73833 | 0.92611 | 74/90 | 5/10 | 0/10 | 10/10 | 0 | 0/10 |
| 5,000 | hybrid_rrf | 0.73833 | 0.92611 | 74/90 | 5/10 | 0/10 | 10/10 | 0 | 0/10 |

AUROC compares 90 positives with ten unanswerable traps. It uses the first hit's negated raw rank or bounded evidence score, zero for an empty list and half credit for ties. Both modes recommended abstention on every trap and 16 answerable queries. Five traps omit the missing attribute, and three share an identical query with an answerable case. Retrieval confidence cannot distinguish those pairs.

Every returned source ID and provenance ID must be visible. The benchmark checks response text for restricted IDs and canaries, confirms the privileged positive controls, verifies sibling-space denial and requires empty all-kind searches on all ten isolation queries (five sensitivity, three sibling and two other-tenant). It checks every returned snippet's actual closing marker after stripping highlights and requires the expected attack canary inside the right source fence in all ten cases. This is search-level proof. The separate MCP suite covers the unchanged wire surface.

## How the ranking works

```ts
const results = await store.search(principal, spaceId, query, {
  mode: 'hybrid_rrf', kinds: ['source'], limit: 10,
});
```

Omitting `mode` or specifying `lexical` keeps the previous behavior. Core also exports `hybridSearchRrf(context, query, options)` for caller-scoped indexes and `reciprocalRankFuse([{ ids, weight }], k)` for standalone best-first ID lists. The store remains responsible for authorization.

1. **Lexical, weight 1.** Keep the calibrated FTS5 ranking, including Porter tokenization, BM25, title and body evidence, dated revisions, explicit supersession and the existing narrow partial fallback. The original engine already expands names, aliases, initials, tags and provenance. Preserve every non-name constraint.
2. **Entity provenance, weight 1.** Give a separate vote only to a resolved visible entity, its declared sources or matching claims citing those sources. Count each document once per list. Incidental mentions of the same word do not establish a second signal. Homonyms remain ambiguous. All four alias variants retained 100% R@10 at both scales. The intended homonym still placed second.
3. **Graph, weight 0.99.** Start from the longest complete matched entity phrase and walk visible links in either direction for at most two edges. Rank neighbors, their provenance and edge evidence by the best path's product of link confidences divided by distance. Resolve ties by kind and ID. Repeated paths cannot multiply votes. Apply remaining query terms to graph candidates. Core uses indexed row IDs to fetch these candidates without scanning every body.
4. **Local fallback, weight 0.75.** On a two-to-eight-term miss with no resolved entity or full match, shortlist up to 64 rows per FTS index using literal and prefix anchors. Retain the qualifier for generic attributes such as “number”. Rank the visible pool by exact term support weighted by `1 + ln((N + 1) / (df + 1))` and discounted character-bigram Dice similarity in the title and body prefix. A reworded interior term can be missing when both ends match. This handles spelling and partial wording overlap. The suite already had successful partial paraphrases, so the measured gain comes from graph coverage.
5. **Fusion and confidence.** Sum `weight / (60 + oneBasedRank)` over lists by kind and ID. The graph weight puts a first uncorroborated neighbor just below the first single-list lexical hit. Stable sorting respects requested recency and demotes explicit supersession. `currentOnly`, date, kind and visibility filters run before paging. Cursors cannot cross modes. RRF orders results while the public `rank` retains BM25 (zero without MATCH). New graph or fuzzy leads are partial, use full-document literal term coverage, score at most 0.5 and cannot create strong evidence. All hybrid snippet kinds use source-specific collision-resistant fences.

Both adapters scope the candidate set to one tenant and space. Traversal requires source-read authority, endpoints in the same space and accepted provenance. New Azure snapshots include compact edges and a lookup of searchable sources. A delta shadows the old row even if the replacement is not searchable. Older snapshots fall back to partition-scoped Table reads for link and source metadata until a rebuild. This costs extra I/O. See the [core](src/hybridRrf.test.ts) and [Azurite](../azure-store/test/hybridRrf.test.ts) adversarial tests.

## Interpretation and limits

- Seven of ten chains were complete in raw hybrid search, versus zero in lexical. Four chains have two sources, three have three and three have four. The last three each need a third edge to retrieve the final source. This explains the 92.5% ceiling on this fixture under the two-hop policy. The first support already ranked first, so multi-hop MRR stayed at 1.
- Paired p50 / p95 overhead was **+0.086 / +0.288 ms** at 1,500 and **+0.229 / +0.413 ms** at 5,000. Class tails vary with scheduling and cache state on a shared host. Sparse graphs and one synthetic seed give limited evidence for busy or densely linked spaces. Azure snapshot size, remote latency and costs were not measured.
- Keep hybrid available for evidence discovery. Validate more seeds, dense graphs and real query distributions before considering a default change. The tests measure ranking, fencing and visibility. They do not establish answer accuracy, general OCR performance or a model's response to injected instructions.
