import { fileURLToPath } from 'node:url';
import { createServer, ServerResponse } from 'node:http';
import { createAzureBackend } from '@vellum/azure-store';
import { createVellumHttpHandler } from '@vellum/mcp-server';

try {
  const { store, authResolver, origin } = await createAzureBackend();
  const handle = createVellumHttpHandler({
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
    server.close(() => clearTimeout(timeout));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
} catch {
  console.error('Vellum startup failed. Check identity grants, storage and authentication settings.');
  process.exitCode = 1;
}
