import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, Socket, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { FAKE_KEY } from './telemetryFixture.js';

// Runs before infra/server.mjs in the child: stubs the Azure backend, listens on an ephemeral
// loopback port and reports it. Telemetry, the exporters and the server itself are all real.
const SERVER_PRELOAD = `
import { registerHooks } from 'node:module';
import { Server } from 'node:http';
const backend = 'export const createAzureBackend = async () => '
  + '({ store: {}, authResolver: async () => null, origin: "http://127.0.0.1" });';
registerHooks({
  resolve: (specifier, context, next) => specifier === '@vellum/azure-store'
    ? { url: 'data:text/javascript,' + encodeURIComponent(backend), shortCircuit: true }
    : next(specifier, context),
});
const listen = Server.prototype.listen;
Server.prototype.listen = function () {
  return listen.call(this, 0, '127.0.0.1', () => console.log('port=' + this.address().port));
};
`;

describe('server process shutdown', () => {
  it('exits on SIGTERM when the ingestion endpoint accepts connections and never responds', async () => {
    const sockets = new Set<Socket>();
    const ingestion = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
    });
    ingestion.listen(0, '127.0.0.1');
    await once(ingestion, 'listening');
    // HTTPS because plain HTTP endpoints are rejected. The TLS handshake is never answered.
    const endpoint = `https://127.0.0.1:${(ingestion.address() as AddressInfo).port}/`;
    const child = spawn(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(SERVER_PRELOAD),
      fileURLToPath(new URL('../../../../infra/server.mjs', import.meta.url)),
    ], {
      env: {
        PATH: process.env.PATH,
        APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=${FAKE_KEY};IngestionEndpoint=${endpoint}`,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => {
      child.kill('SIGKILL');
      for (const socket of sockets) socket.destroy();
      ingestion.close();
    });
    const exited = once(child, 'exit');
    const port = await new Promise<string>((resolve, reject) => {
      let output = '';
      child.stdout!.on('data', (chunk) => {
        output += chunk;
        const match = /port=(\d+)/.exec(output);
        if (match) resolve(match[1]!);
      });
      child.once('exit', () => reject(new Error('server exited before listening')));
    });
    const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { connection: 'close' } });
    expect(response.status).toBe(200);
    await response.text();

    child.kill('SIGTERM');
    const deadline = new AbortController();
    const result = await Promise.race([
      exited,
      delay(8_000, 'still running 8s after SIGTERM', { signal: deadline.signal }),
    ]);
    deadline.abort();
    expect(result).toEqual([0, null]);
    // Proves the exporter really did reach the unresponsive endpoint.
    expect(sockets.size).toBeGreaterThan(0);
  }, 30_000);
});
