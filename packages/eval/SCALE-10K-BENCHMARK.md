# Vellum at 10,000 documents

> Measured before sensitivity labels were removed. Five isolation cases have since moved from the main space to a sibling space or another tenant, so current corpus hashes differ.

**Recall@10 held at 93.1% across all four sizes.** Doubling from 5k to 10k roughly doubled the SQLite footprint and search p95. Ingest took 3.35× as long. The largest observed process high-water mark plus one snapshot buffer left **407 MiB** against 1 GiB. The offline model puts first-month Table and Blob storage and requests at **$0.27**. Production CPU, memory and total spend remain unverified.

## Live scoped MCP

Five sequential passes of 200 → 1,500 → 5,000 → 10,000 on 2026-12-26 UTC, each scale in a fresh process. Revision `f0a390028acd40d13b76c31c1fdec62d2a88f4fd`, Node v24.22.1, SQLite 3.54.1, macOS 27.3.1, Apple M4 Max, 64 GiB. No Azure deployment, LLM calls or paid OCR. Values are **medians of five runs per column**. Times are milliseconds, sizes are MiB (2²⁰ bytes).

| Docs | R@1 / 5 / 10 (%) | MRR@10 | Search p50 / p95 / p99 | Search p99 range | All calls p50 / p95 / p99 | Ingest | FTS rebuild |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | 81.9 / 93.1 / 93.1 | .972 | 1.40 / 5.37 / 7.68 | 6.49–31.65 | 1.28 / 4.36 / 6.53 | 122 | 12 |
| 1,500 | 81.9 / 93.1 / 93.1 | .972 | 1.92 / 4.54 / 8.81 | 6.00–14.16 | 1.49 / 4.57 / 8.65 | 301 | 74 |
| 5,000 | 81.9 / 93.1 / 93.1 | .972 | 2.62 / 5.99 / 9.74 | 7.60–18.41 | 1.52 / 5.79 / 8.25 | 1,283 | 248 |
| 10,000 | 81.9 / 93.1 / 93.1 | .972 | 3.92 / 12.29 / 18.15 | 13.00–104.01 | 1.90 / 11.95 / 17.50 | 4,304 | 517 |

- **Latency.** Each run timed 482 SDK calls to 13 tools via scoped Streamable HTTP on loopback, including 28 expected denials. Search covers 162 successful `kb_search` calls, including probes. Nearest-rank search p99 is the second slowest call. The shared host reached a one-minute load average of 213 on 16 logical CPUs during pass five. All samples remain included. At 10k search p95 ranged from 9.31 to 33.58 ms. Treat tails as diagnostic. The client, fixtures and server shared one Node process without replica limits.
- **Recall.** Seed 42017 fixes 110 questions across ten classes and 129 planted documents. At 10k the other 9,871 are synthetic distractors. Ranking averages 90 questions with visible sources. Multi-hop search found 37.5% of supporting sources at ten, but traversal completed all ten chains. All five homonyms needed candidate disambiguation. Queries with matches beyond ten grew from 0 to 60 to 70 to 77. Search recommended abstention on 6/10 unanswerable cases at 200 and 10/10 thereafter. At 10k, 74/90 answerable searches had strong evidence.
- **Checks.** Every pass had zero leaks, zero raw attack snippets and full citation, PDF, OCR and isolation controls. Medium and large matched the unchanged baselines. The first 10k run supplied the [compact xlarge baseline](baselines/xlarge.json). The next four matched it with zero regressions. A fixed question set tests distractor density only.

## SQLite and process memory

| Docs | Core VACUUM INTO | Proxy largest / all | Peak RSS / heap used | RSS growth | Growth bytes/doc | OS peak RSS | Headroom incl. download |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | 0.59 | 0.24 / 0.30 | 322.2 / 165.2 | 273.3 | 1,432,623 | 339.3 | 684.5 |
| 1,500 | 3.06 | 1.73 / 1.78 | 354.7 / 177.4 | 305.6 | 213,660 | 371.0 | 651.3 |
| 5,000 | 9.60 | 5.62 / 5.67 | 399.8 / 213.2 | 351.0 | 73,612 | 450.3 | 568.1 |
| 10,000 | 19.02 | 11.23 / 11.29 | 509.0 / 272.7 | 460.0 | 48,230 | 582.3 | 430.4 |

Ingest includes public core writes, 98 graph jobs and 15 setup MCP calls. Rebuild separately times [core FTS5](../core/src/ftsIndex.ts) construction before export across three partitions, excluding five pending scans. At 10k the three exports totaled 19,947,520 bytes. The [snapshot proxy](src/benchmark.ts) mirrors [Azure's](../azure-store/src/sqliteSnapshot.ts) search metadata, claim text and routing tables, retaining core ID widths and SQLite free pages. It includes 69 entity routes (15 aliases on ten entities) and zero explicit supersession routes. The fixture expresses updates through text and dates. The largest closed file measured 11,776,000 bytes.

| 10k checkpoint | RSS | Heap used | Heap total | External | Array buffers |
| --- | ---: | ---: | ---: | ---: | ---: |
| baseline | 48.87 | 23.32 | 34.27 | 4.05 | 0.26 |
| postGenerate | 144.08 | 71.24 | 115.70 | 4.05 | 0.26 |
| postIngest | 381.66 | 114.46 | 245.16 | 4.78 | 0.80 |
| postFtsRebuild | 394.00 | 133.24 | 246.59 | 4.78 | 0.80 |
| postSnapshot | 387.91 | 100.66 | 236.25 | 4.78 | 0.77 |
| peakDuringEval | 508.99 | 272.74 | 363.05 | 5.49 | 1.51 |
| postTeardown | 501.71 | 222.99 | 342.80 | 4.71 | 0.74 |

`process.memoryUsage()` peaks are independent counter maxima. Evaluation samples bracket the run and follow every timed call. RSS growth subtracts the pre-generation baseline. Fixed SDK and fixture overhead inflates bytes/doc at small scales. Array buffers overlap external memory. Closing both endpoints, the client and store does not force GC. Residual RSS alone cannot establish a leak.

The [0.5 vCPU / 1 GiB replica](../../infra/main.bicep) check subtracts the higher of sampled RSS and process-lifetime OS peak RSS, then one largest-snapshot buffer. Within these five passes the highest 10k reading was 605.63 MiB by the OS measure. Container accounting, file cache, SDK buffers, concurrent traffic and CPU throttling can change the result.

## Offline Azure projection

| Docs | Seed rows / EGTs | Seed blobs | Table / retained blobs | Download / cold I/O (ms) | Serial reads (s) | Storage + requests = first month (USD) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | 1,113 / 512 | 0.15 | 60.79 / 1.33 | 19.69 / 49.69 | 1.95 | .0061 + .0976 ≈ .1037 |
| 1,500 | 3,713 / 1,812 | 0.84 | 66.17 / 7.96 | 79.06 / 109.06 | 14.98 | .0072 + .1187 ≈ .1260 |
| 5,000 | 10,713 / 5,312 | 2.66 | 80.64 / 25.34 | 234.69 / 264.69 | 50.05 | .0104 + .1760 ≈ .1863 |
| 10,000 | 20,713 / 10,312 | 5.30 | 101.34 / 50.44 | 459.22 / 489.22 | 100.16 | .0148 + .2576 ≈ .2724 |

- **Storage.** One entity group transaction per mutation, including a head write and audit. At 10k that is 3 spaces + 10,000 adds + 3 × 98 job operations + 15 directive operations. The largest modeled UTF-16 source property was 2,062 bytes at every size, leaving 63,474 bytes under 64 KiB and 61,938 under the adapter guard. This covers 400-character previews and small fixture page metadata. Seed blobs include originals, derived text and two copies of job results.
- **I/O.** Assume 10 ms per operation and 25 MiB/s. A fresh snapshot cache miss needs one download plus three Table trips for head, recheck and audit. Startup, authentication, hashing, disk, CPU, retries and stale-index deltas are extra. Serial rebuild reads cover all partitions, excluding the snapshot upload. At 10k, 9,995 round trips consume 99.95 s before transferring any text.
- **Budget.** The [scenario](README.md#scale-and-azure-model) prices one seed, 30,000 current-index searches, 30 cold downloads and four retained rebuilds. At 10k that gives 50,725 rows after audits, 114,925 Table transactions, 40,402 Blob reads and 10,223 writes. Assumed rates are $0.10/GiB-month, $0.01/10k Table transactions or Blob reads, $0.10/10k Blob writes. The subtotal consumes 1.36% of $20. **$19.73 remains** for compute, logs, networking, backups, identity and other services. Actual region prices and total spend need separate verification.

## Beyond 10k

1. Profile [partition drafts](../core/src/partition.ts) first. Each write copies growing maps and audit history. Test bounded batches of 100 and 500 local imports with rollback, audit and isolation checks. Keep Azure transaction limits separate.
2. Keep rebuilds off the cold search path. Test four then eight concurrent Blob reads with a byte cap, ordered writes, integrity checks and retry backoff. Retain the per-partition integrity check and coalesce concurrent downloads of the same snapshot. Track p95 for change feeds too. It rose from 8.52 to 17.82 ms from 5k to 10k.
3. Before increasing capacity, repeat at 15k and 20k with larger files, denser graphs and 1/4/8 readers under the actual CPU and RAM limits. Measure container memory including file cache. Use 768 MiB as a proposed review threshold to leave 25% reserve. Reprice observed replica-seconds, job runs, audit retention and logs against the remaining budget.

## Reproduce

Follow the [build steps](README.md#reproduce) from the workspace root. This loop writes full reports to a new ignored directory. Compare each metric across the five runs using its middle value. The [test](test/scale10k.test.ts) pins all four logical SHA-256 digests. The `10k` alias and `xlarge` share `ed350ce017823d0b676b5b055b39910f0c4f828f5e25ad758d573fb49fda0388`.

```sh
set -e
mkdir -p packages/eval/results
out=$(mktemp -d packages/eval/results/curve.XXXXXX)
for pass in 1 2 3 4 5; do
  for size in small medium large xlarge; do
    set --
    if [ "$size" != small ]; then
      set -- --baseline "packages/eval/baselines/$size.json"
    fi
    node packages/eval/dist/cli.js --scale "$size" --seed 42017 "$@" \
      --json "$out/$pass-$size.json"
  done
done
```
