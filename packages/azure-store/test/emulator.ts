import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { TableClient } from '@azure/data-tables';
import { BlobServiceClient, type ContainerClient } from '@azure/storage-blob';
import { afterAll, aroundEach, beforeAll } from 'vitest';

// One real Azurite process per isolated Vitest file. Let the OS allocate ports
// and wait for Azurite's bound addresses instead of probing and releasing ports.
export function emulator() {
  const account = 'vellumtest', key = randomBytes(64).toString('base64');
  let child: ChildProcess;
  let connection: string;
  let blobs: BlobServiceClient;
  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const server = child = spawn(process.execPath, [
      '--require', require.resolve('./noTelemetry.cjs'), require.resolve('azurite/dist/src/azurite.js'),
      '--blobPort', '0', '--tablePort', '0', '--queuePort', '0', '--inMemoryPersistence',
      '--skipApiVersionCheck', '--silent', '--disableTelemetry',
    ], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, AZURITE_DB: undefined, AZURITE_ACCOUNTS: account + ':' + key },
    });
    const endpoints = new Map<string, string>();
    const lines = createInterface({ input: server.stdout });
    const ready = Promise.withResolvers<void>();
    server.once('error', ready.reject);
    server.once('exit', code => ready.reject(Error('Azurite exited before startup: ' + code)));
    lines.on('line', line => {
      const match = /^Azurite (Blob|Table) service is successfully listening at (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
      if (match) endpoints.set(match[1]!, match[2]! + '/' + account);
      if (endpoints.size === 2) ready.resolve();
    });
    await ready.promise;
    connection = `DefaultEndpointsProtocol=http;AccountName=${account};AccountKey=${key};` +
      `BlobEndpoint=${endpoints.get('Blob')};TableEndpoint=${endpoints.get('Table')};`;
    blobs = BlobServiceClient.fromConnectionString(connection);
  }, 30000);
  afterAll(async () => {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(kill); }
  }, 15000);

  // Even tests with the same tenant or destructive token-table operations have
  // disjoint data. Azurite drops its in-memory storage on shutdown.
  const clients = new AsyncLocalStorage<{ table: TableClient; tokens: TableClient; container: ContainerClient }>();
  aroundEach(async run => {
    const id = randomUUID().replaceAll('-', '');
    const table = (prefix: string) => TableClient.fromConnectionString(connection, prefix + id,
      { allowInsecureConnection: true });
    const db = { table: table('space'), tokens: table('tokens'), container: blobs.getContainerClient('vellum-' + id) };
    await Promise.all([db.table.createTable(), db.tokens.createTable(), db.container.create()]);
    await clients.run(db, run);
  });
  return {
    get table() { return clients.getStore()!.table; },
    get tokens() { return clients.getStore()!.tokens; },
    get container() { return clients.getStore()!.container; },
  };
}
