import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, ServerResponse } from 'node:http';
import { createAzureBackend } from '@vellum/azure-store';
import { createVellumHttpHandler, createVellumTelemetry } from '@vellum/mcp-server';

try {
  const { store, authResolver, origin } = await createAzureBackend();
  const { version: serviceVersion } = JSON.parse(
    readFileSync(new URL('../packages/mcp-server/package.json', import.meta.url), 'utf8'),
  );
  // Telemetry is opt-in, and a malformed value yields a no-op recorder.
  const connectionString = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  const telemetry = connectionString
    ? createVellumTelemetry({
        connectionString,
        serviceVersion,
        // With the request drain below, this fits a 30 second termination grace period.
        timeoutMs: 4_000,
      })
    : undefined;
  const handle = createVellumHttpHandler({
    telemetry,
    store,
    auth: authResolver,
    mode: 'live',
    storageBackend: 'azure',
    expectedOrigin: origin,
    staticDir: fileURLToPath(new URL('../packages/web/dist', import.meta.url)),
  });
  // M1 provides a generic Bearer challenge. Supply the canonical MCP discovery
  // URI independently of untrusted forwarded Host headers.
  class Response extends ServerResponse {
    setHeader(name, value) {
      if (name.toLowerCase() === 'www-authenticate' && value === 'Bearer') {
        value =
          'Bearer resource_metadata="' +
          origin +
          '/.well-known/oauth-protected-resource/mcp", scope="vellum"';
      }
      return super.setHeader(name, value);
    }
  }
  const server = createServer({ ServerResponse: Response }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }).listen(8080, '0.0.0.0');
  const shutdown = () => {
    if (!server.listening) return;
    // Drain in-flight requests, with a bound for stalled or streaming clients.
    const timeout = setTimeout(() => server.closeAllConnections(), 25_000);
    timeout.unref();
    server.close(async () => {
      clearTimeout(timeout);
      if (!telemetry) return;
      await telemetry.shutdown();
      // Shutdown is bounded, but an unresponsive ingestion endpoint can leave the exporter's
      // socket open, which would keep the process alive until it is killed.
      process.exit(process.exitCode ?? 0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
} catch {
  console.error('Vellum startup failed. Check identity grants, storage and authentication settings.');
  process.exitCode = 1;
}
