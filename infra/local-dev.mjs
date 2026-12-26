/**
 * Local full-stack dev server: wires @vellum/core (InMemorySpaceStore + seeded synthetic vault)
 * into @vellum/mcp-server (Streamable HTTP /mcp + Human Viewer REST /api/* + built @vellum/web SPA).
 *
 * Usage:
 *   VELLUM_LOCAL_DEV=1 PORT=8787 node infra/local-dev.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { InMemorySpaceStore, seedSyntheticVault, DEFAULT_DEV_PRINCIPAL } from '@vellum/core';
import { startVellumServer, createLocalDevAuthResolver } from '@vellum/mcp-server';

if (process.env.VELLUM_LOCAL_DEV !== '1') {
  console.error(
    'Refusing to start unauthenticated local dev server without explicit opt-in.\n' +
      'Set VELLUM_LOCAL_DEV=1 to start the synthetic local dev server (loopback only):\n' +
      '  VELLUM_LOCAL_DEV=1 PORT=8787 node infra/local-dev.mjs',
  );
  process.exit(1);
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const host = (process.env.HOST ?? '127.0.0.1').trim();
if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
  console.error(
    `Refusing to bind local dev server to non-loopback HOST "${host}".\n` +
      'Allowed loopback hosts: 127.0.0.1, localhost, ::1.',
  );
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const webDist = path.join(repoRoot, 'packages', 'web', 'dist');

const store = new InMemorySpaceStore();
await seedSyntheticVault(store);

const auth = createLocalDevAuthResolver(DEFAULT_DEV_PRINCIPAL);
const port = Number(process.env.PORT ?? 8787);

const started = await startVellumServer({
  store,
  auth,
  mode: 'local-synthetic',
  storageBackend: 'in-memory-fts5',
  staticDir: existsSync(webDist) ? webDist : undefined,
  port,
  host,
});

console.log(`Vellum local server listening at ${started.url}`);
console.log(`  MCP Streamable HTTP: ${started.url}/mcp`);
console.log(`  Human Viewer API:    ${started.url}/api/spaces`);
if (existsSync(webDist)) {
  console.log(`  Human Viewer SPA:    ${started.url}/`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    started.close().finally(() => process.exit(0));
  });
}
