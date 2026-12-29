import { once } from 'node:events';
import { Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';

const handler = vi.hoisted(() => vi.fn());
vi.mock('@vellum/azure-store', () => ({ createAzureBackend: async () => ({}) }));
vi.mock('@vellum/mcp-server', () => ({ createVellumHttpHandler: handler }));

test.each(['SIGINT', 'SIGTERM'] as const)(
  'server resolves assets from its module and drains on %s',
  async (signal) => {
    vi.resetModules();
    const listen = Server.prototype.listen;
    let server!: Server;
    const listening = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<ServerResponse>();
    handler.mockReturnValue(async (_req: unknown, res: ServerResponse) => pending.resolve(res));
    // Use the real HTTP server on an ephemeral loopback port.
    const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
      server = this;
      return Reflect.apply(listen, this, [0, '127.0.0.1', listening.resolve]);
    });
    const signals = vi.spyOn(process, 'once');
    try {
      await import('../../../infra/server.mjs');
      await listening.promise;
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          staticDir: fileURLToPath(new URL('../../../packages/web/dist', import.meta.url)),
        }),
      );
      const response = fetch('http://127.0.0.1:' + (server.address() as { port: number }).port, {
        headers: { connection: 'close' },
      });
      const res = await pending.promise;
      const closed = once(server, 'close');
      const shutdown = signals.mock.calls.find(([event]) => event === signal)![1];
      shutdown();
      expect(server.listening).toBe(false);
      res.end('finished');
      expect(await (await response).text()).toBe('finished');
      await closed;
    } finally {
      for (const [event, listener] of signals.mock.calls)
        if (event === 'SIGINT' || event === 'SIGTERM') process.off(event, listener);
      signals.mockRestore();
      spy.mockRestore();
      server?.closeAllConnections();
      if (server?.listening) server.close();
    }
  },
);
