// Run after the production build. Count filesystem bytes, not rounded Vite output.
// Each asset is compressed independently, as it would be served over HTTP.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const totals = { files: 0, bytes: 0, fonts: 0, fontBytes: 0, jsGzip: 0, cssGzip: 0 };
for (const file of readdirSync(dist, { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const bytes = readFileSync(join(file.parentPath, file.name));
  totals.files++;
  totals.bytes += bytes.length;
  if (/\.woff2?$/.test(file.name)) {
    totals.fonts++;
    totals.fontBytes += bytes.length;
  } else if (/\.(js|css)$/.test(file.name)) {
    const gzip = gzipSync(bytes).length;
    totals[file.name.endsWith('.js') ? 'jsGzip' : 'cssGzip'] += gzip;
    console.log(`${file.name} — ${bytes.length} bytes, ${gzip} gzip`);
  }
}
console.log(totals);
