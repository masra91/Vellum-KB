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

## File sources

The viewer uses the browser's PDF and raster image renderers. The demo PDF,
PNG, and local extraction code load with the synthetic store. The bundle audit
checks that the two fixture names stay in the lazy chunk. The live browser
suite also checks that a server session never requests that chunk.

## Run from the repository root

Build the core and MCP server packages first. Use a cached Playwright Chromium
or set `VELLUM_CHROMIUM_PATH` to a compatible Chromium executable. Run each check
after the previous one finishes.

```sh
npm run typecheck --workspace=@vellum/web
npm run build --workspace=@vellum/web
node packages/web/scripts/bundle-audit.mjs
npx vitest run --root packages/web --maxWorkers=1 --no-file-parallelism
node packages/web/scripts/e2e-hardening.mjs
node packages/web/scripts/capture-screenshots.mjs --live
```

The live checks start fresh loopback servers with in-memory vaults. The
interactive suite checks both note and file permission denials, counting
intentional 403 network diagnostics separately from application errors.
The read-only live capture uses the PDF and PNG seeded by the core package.

For the standalone file journey and screenshots, build the viewer and run
these commands with `VELLUM_BASE_URL` unset.

```sh
node packages/web/scripts/e2e-hardening.mjs --standalone
node packages/web/scripts/capture-screenshots.mjs
```

Both walks cover the Sources grid, selected-file modal and image reader.
The interactive suite also checks the keyboard picker, size guard, drag and
drop, retry, PDF page anchors, preview toggle, inert HTML, original bytes,
and upload audit. Demo originals and queue changes last for the session.

Set `VELLUM_MATRIX_DIR` for the live responsive checks and `VELLUM_SHOTS_DIR`
to change the 15-shot destination. With `VELLUM_BASE_URL`, the capture script
performs a read-only walk that expects a pending PNG and an extracted file
visible on the first screen of the Sources grid.
