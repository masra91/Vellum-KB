# Human Viewer performance and browser checks

## Razor Wave 3

The production build on Node 24.22.1 and Vite 8.4.4 produced the following results.
The baseline is `708e445852350f0ec9808b7c24fc1b260bc0347b`. The audit counts every
file in `dist/` and uses Node's default `gzipSync` separately on each asset. Vite's
rounded gzip estimates differ slightly.

| Measurement | Baseline | Wave 3 |
| --- | ---: | ---: |
| Files | 121 | 24 |
| Total bytes | 1,966,814 | 886,990 |
| Font assets | 118 | 20 |
| Font bytes | 1,512,804 | 438,420 |
| Entry JS bytes | 392,084 | 309,318 |
| Entry JS gzip bytes | 108,363 | 89,909 |
| Separate demo JS gzip bytes | 0 | 20,987 |
| All JS gzip bytes | 108,363 | 110,896 |
| CSS bytes | 60,744 | 49,389 |
| CSS gzip bytes | 10,230 | 9,288 |

Live sessions avoid 18,454 compressed JS bytes at startup. The demo fixtures
previously shipped in the entry file. Counting the new demo chunk too, compressed
JS grew by 2,533 bytes. The full output shrank by 54.9%. The two sampled Vite
bundling times were 457 ms and 423 ms. Wall time for the full build including
TypeScript varied with host load, so these samples do not establish a build speedup.

Fontsource supplies the Latin and Latin Extended WOFF2 faces and their Unicode
ranges. Other scripts use system fallbacks. The Chromium check requests both
subsets for each weight and style, verifies same-origin assets and checks that
only the standalone demo requests the fixture chunk.

For the seeded desktop graph, a 50 CSS pixel diagonal drag or pan originally
moved 50 pixels horizontally and 45.57 vertically. It now moves 50 on each axis.
A local requestAnimationFrame sample during three 20-step out-and-back gestures
gave 95th-percentile frame intervals of 16.8 ms for dragging and 16.7 ms for
panning before the change, and 16.7 ms for both after. These observations apply
to the 16-node seed. The repeatable test checks position accuracy without a
machine-dependent frame-rate threshold.

## Run from the repository root

Build the core and MCP server packages first. Use a cached Playwright Chromium.
Run the checks sequentially.

```sh
npm run typecheck --workspace=@vellum/web
npm run build --workspace=@vellum/web
node packages/web/scripts/bundle-audit.mjs
npx vitest run --root packages/web --maxWorkers=1 --no-file-parallelism
node packages/web/scripts/e2e-hardening.mjs
node packages/web/scripts/capture-screenshots.mjs --live
```

The mutation suite always starts its own loopback server with a fresh in-memory
vault on an ephemeral port. The expected 403 network diagnostic is counted
separately from application errors. Set `VELLUM_MATRIX_DIR` to save intermediate
responsive screenshots. Set `VELLUM_SHOTS_DIR` to change the 13-shot destination.
The capture script also supports a read-only walk of `VELLUM_BASE_URL`, or Vite
preview when neither a URL nor `--live` is supplied.
