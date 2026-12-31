import { describe, expect, it } from 'vitest';
import { startVellumServer } from '../index.js';
import {
  OWNER_TOKEN, store, server, sources, authHeaders, get, post, listTools, setupLiveServer,
} from './liveServerFixture.js';
import { protocolTests } from './protocolTests.js';
import { viewerTests } from './viewerTests.js';
import { permissionsTests } from './permissionsTests.js';
import { regressionsTests } from './regressionsTests.js';

describe('@vellum/mcp-server live HTTP integration', () => {
  setupLiveServer();

  describe('Health, security headers, auth routes, and static SPA serving', () => {
    it('serves GET /health with security headers', async () => {
      const res = await fetch(`${server.url}/health`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      const body = (await res.json()) as { ok: boolean; service: string; mode: string; timestamp: string };
      expect(body.ok).toBe(true);
      expect(body.service).toBe('vellum');
      expect(body.mode).toBe('synthetic');
      expect(typeof body.timestamp).toBe('string');
    });

    it('delegates /.well-known/* to AuthResolver.handleAuthRoute', async () => {
      const res = await fetch(`${server.url}/.well-known/oauth-protected-resource`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ resource: 'https://vellum.example/mcp' });
    });

    it('serves static files, SPA fallback, and blocks traversal/dotfiles', async () => {
      const rootRes = await fetch(`${server.url}/`);
      expect(rootRes.status).toBe(200);
      expect(await rootRes.text()).toContain('Vellum SPA');

      const jsRes = await fetch(`${server.url}/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('text/javascript');

      const spaRes = await fetch(`${server.url}/spaces/space_main/graph`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('Vellum SPA');

      const dotRes = await fetch(`${server.url}/.env`);
      expect(dotRes.status).toBe(403);

      const traversalRes = await fetch(`${server.url}/..%2F..%2Fetc/passwd`);
      expect(traversalRes.status).toBe(403);
    });
  });

  describe('Authentication, body limits, and malformed JSON', () => {
    it('returns 401 on unauthenticated /mcp and /api/* requests', async () => {
      const mcpRes = await post('/mcp', listTools, {}, null);
      expect(mcpRes.status).toBe(401);
      expect(mcpRes.headers.get('www-authenticate')).toBe('Bearer');
      expect(mcpRes.headers.get('cache-control')).toBe('no-store');

      const apiRes = await fetch(`${server.url}/api/spaces`);
      expect(apiRes.status).toBe(401);
      expect(apiRes.headers.get('cache-control')).toBe('no-store');

      const badTokRes = await get('/api/auth/session', 'wrong_token');
      expect(badTokRes.status).toBe(401);
    });

    it('forwards a resolver-supplied WWW-Authenticate challenge on MCP 401s and defaults to Bearer', async () => {
      const challenge = 'Bearer resource_metadata="https://vellum.example/.well-known/oauth-protected-resource/mcp", scope="vellum"';
      let wwwAuthenticate: string | undefined = challenge;
      const custom = await startVellumServer({
        store,
        auth: {
          getEnabledProviders: () => [],
          resolveRequest: async () => ({
            ok: false, status: 401, error: 'Authentication required', ...(wwwAuthenticate && { wwwAuthenticate }),
          }),
        },
      });
      try {
        for (const expected of [challenge, 'Bearer']) {
          wwwAuthenticate = expected === 'Bearer' ? undefined : expected;
          for (const method of ['POST', 'GET']) {
            const res = await fetch(`${custom.url}/mcp`, { method });
            expect([method, res.status, res.headers.get('www-authenticate')]).toEqual([method, 401, expected]);
          }
        }
      } finally {
        await custom.close();
      }
    });

    it('returns 413 when body exceeds maxBodyBytes and 400 on malformed JSON', async () => {
      const hugePayload = JSON.stringify({ title: 'big', content: 'x'.repeat(5000), why: 'test' });

      const api413 = await post(sources, hugePayload);
      expect(api413.status).toBe(413);

      const mcp413 = await post('/mcp', hugePayload);
      expect(mcp413.status).toBe(413);

      const api400 = await post(sources, '{not-valid-json');
      expect(api400.status).toBe(400);

      const mcp400 = await post('/mcp', '{not-valid-json');
      expect(mcp400.status).toBe(400);
    });

    it('handles GET /mcp (405) and DELETE /mcp (200) cleanly in stateless mode', async () => {
      const getRes = await get('/mcp');
      expect(getRes.status).toBe(405);

      const delRes = await fetch(server.url + '/mcp', { method: 'DELETE', headers: authHeaders(OWNER_TOKEN) });
      expect(delRes.status).toBe(200);
    });
  });

  protocolTests();
  viewerTests();
  permissionsTests();
  regressionsTests();
});
