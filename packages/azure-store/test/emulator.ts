import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer, createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TableClient } from '@azure/data-tables';
import { BlobServiceClient } from '@azure/storage-blob';
import { afterAll, beforeAll } from 'vitest';

export function emulator() {
  const processes: ChildProcess[] = [];
  const account = 'vellumtest',
    key = randomBytes(64).toString('base64');
  let directory: string;
  const clients = {} as {
    table: TableClient;
    tokens: TableClient;
    container: ReturnType<BlobServiceClient['getContainerClient']>;
  };
  async function start(service: 'blob' | 'table') {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    server.close();
    await once(server, 'close');
    const root = dirname(createRequire(import.meta.url).resolve('azurite/package.json'));
    const child = spawn(
      process.execPath,
      [
        join(root, 'dist/src', service, 'main.js'),
        '--location',
        directory,
        '--' + service + 'Port',
        String(port),
        '--skipApiVersionCheck',
        '--silent',
        '--disableTelemetry',
      ],
      { stdio: 'ignore', env: { ...process.env, AZURITE_ACCOUNTS: account + ':' + key } },
    );
    processes.push(child);
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      const socket = createConnection(port, '127.0.0.1');
      if (
        await once(socket, 'connect').then(
          () => true,
          () => false,
        )
      ) {
        socket.destroy();
        return 'http://127.0.0.1:' + port + '/' + account;
      }
      await delay(50);
    }
    throw Error('Azurite ' + service + ' failed to start');
  }
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'vellum-azurite-'));
    const [blob, table] = await Promise.all([start('blob'), start('table')]);
    const connection =
      'DefaultEndpointsProtocol=http;AccountName=' +
      account +
      ';AccountKey=' +
      key +
      ';BlobEndpoint=' +
      blob +
      ';TableEndpoint=' +
      table +
      ';';
    clients.table = TableClient.fromConnectionString(connection, 'vellumspace', {
      allowInsecureConnection: true,
    });
    clients.tokens = TableClient.fromConnectionString(connection, 'vellumtokens', {
      allowInsecureConnection: true,
    });
    clients.container = BlobServiceClient.fromConnectionString(connection).getContainerClient('vellum');
    await Promise.all([
      clients.table.createTable(),
      clients.tokens.createTable(),
      clients.container.create(),
    ]);
  }, 30000);
  afterAll(async () => {
    await Promise.all(
      processes.map(async (p) => {
        if (p.exitCode !== null) return;
        const exited = once(p, 'exit');
        p.kill('SIGTERM');
        const kill = setTimeout(() => p.kill('SIGKILL'), 3000);
        await exited;
        clearTimeout(kill);
      }),
    );
    if (directory) await rm(directory, { recursive: true, force: true });
  }, 15000);
  return clients;
}
