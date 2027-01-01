import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ClaimWorkResult, WorkItem } from '@vellum/core';
import { describe, expect, it, vi } from 'vitest';
import {
  createLocalDevAuthResolver, redactSensitiveText, sanitizeErrorMessage, startVellumServer,
} from '../index.js';
import {
  execFileAsync, REPO_ROOT, OWNER_TOKEN, READER_TOKEN, WORKER_TOKEN, type ToolError, store, server,
  sources, get, main, post, listTools, toolRequest, callMcpTool,
} from './liveServerFixture.js';

export function regressionsTests() {
  describe('Security remediation regression tests', () => {
    it('tightens sanitizeErrorMessage and redactSensitiveText so /app/dist/service.js, apiKey=EXAMPLE, and password: EXAMPLE never leak', async () => {
      const leakErr = new Error(
        'Crash in /app/dist/service.js with apiKey=EXAMPLE and password: EXAMPLE and sig=abc123token\n    at run (/app/dist/service.js:42:9)',
      );
      const sanitized = sanitizeErrorMessage(leakErr);
      expect(sanitized).not.toContain('/app/dist/service.js');
      expect(sanitized).not.toContain('apiKey=EXAMPLE');
      expect(sanitized).not.toContain('password: EXAMPLE');
      expect(sanitized).not.toContain('EXAMPLE');
      expect(sanitized).not.toContain('abc123token');

      // Unexpected JS runtime errors fall back to safe generic message
      expect(sanitizeErrorMessage(new TypeError("Cannot read properties of undefined (reading 'secret')"))).toBe(
        'Internal server error',
      );

      // redactSensitiveText preserves non-secret context while scrubbing secrets & paths (incl. escaped nested JSON, embedded quotes, & colon-prefixed paths)
      const nestedJson = JSON.stringify({
        message: JSON.stringify({ access_token: 'TOK_NESTED_1', AccountKey: 'ACCT_NESTED_2' }),
      });
      const embeddedQuoteJson = JSON.stringify({ access_token: 'part"SECRET_SUFFIX' });
      const redactedWorkerErr = redactSensitiveText(
        `Upstream failed open:/workspace/worker/config.json /app/dist/service.js ${nestedJson} ${embeddedQuoteJson} Bearer tok_live_999 apiKey=EXAMPLE password: EXAMPLE token=xyz secret=s1 sig=sig999\n    at worker (/Users/dev/worker.ts:12:4)`,
      );
      expect(redactedWorkerErr).toContain('Upstream failed');
      expect(redactedWorkerErr).not.toContain('/app/dist/service.js');
      expect(redactedWorkerErr).not.toContain('/workspace');
      expect(redactedWorkerErr).not.toContain('/Users/dev/worker.ts');
      expect(redactedWorkerErr).not.toContain('TOK_NESTED_1');
      expect(redactedWorkerErr).not.toContain('ACCT_NESTED_2');
      expect(redactedWorkerErr).not.toContain('SECRET_SUFFIX');
      expect(redactedWorkerErr).not.toContain('tok_live_999');
      expect(redactedWorkerErr).not.toContain('EXAMPLE');
      expect(redactedWorkerErr).not.toContain('xyz');
      expect(redactedWorkerErr).not.toContain('s1');
      expect(redactedWorkerErr).not.toContain('sig999');
      expect(redactedWorkerErr).not.toContain('at worker');

      // Scheme mismatch: https:// Origin on an http:// listener MUST return 403
      const parsedUrl = new URL(server.url);
      const schemeMismatch = await post(sources, {}, { Origin: `https://${parsedUrl.host}` }, WORKER_TOKEN);
      expect(schemeMismatch.status).toBe(403);
    });

    it('redacts secrets and paths in queue_fail.error before storage and in MCP/REST workItem.errors responses', async () => {
      const enq = await callMcpTool<{ workItem: WorkItem }>(WORKER_TOKEN, 'queue_enqueue', {
        type: 'compose_summary',
        inputRefs: ['src_seed_1'],
        maxAttempts: 1,
        why: 'regression test for worker error redaction',
      });
      expect(enq.isError).toBe(false);
      const workItemId = enq.data.workItem.id;

      const claimed = await callMcpTool<ClaimWorkResult & { claimed: boolean }>(WORKER_TOKEN, 'queue_claim', {
        capabilities: ['compose_summary'], why: 'lease the summary item',
      });
      expect(claimed.isError).toBe(false);
      expect(claimed.data.workItem.id).toBe(workItemId);

      const failed = await callMcpTool<{ workItem: WorkItem; deadLettered: boolean }>(WORKER_TOKEN, 'queue_fail', {
        workItemId,
        leaseToken: claimed.data.workItem.leaseToken,
        error:
          'Parser crashed in /app/dist/service.js with Bearer secret_abc apiKey=EXAMPLE password: EXAMPLE sig=rawsig123\n    at parse (/Users/mason/worker.ts:88:2)',
        retryable: false,
        why: 'recording sanitized failure',
      });
      expect(failed.isError).toBe(false);
      const errMsg = failed.data.workItem.errors[0]?.message ?? '';
      expect(errMsg).not.toContain('/app/dist/service.js');
      expect(errMsg).not.toContain('/Users/mason');
      expect(errMsg).not.toContain('secret_abc');
      expect(errMsg).not.toContain('EXAMPLE');
      expect(errMsg).not.toContain('rawsig123');
      expect(errMsg).not.toContain('at parse');

      // Also verify REST GET /queue returns redacted errors (even for pre-existing dirty store records)
      const restQueue = await main('/queue?status=dead_letter');
      expect(restQueue.status).toBe(200);
      const queueBody = (await restQueue.json()) as {
        items: Array<{ id: string; errors: Array<{ message: string }> }>;
      };
      const found = queueBody.items.find((i) => i.id === workItemId);
      expect(found).toBeDefined();
      expect(found!.errors[0]?.message).not.toContain('EXAMPLE');
      expect(found!.errors[0]?.message).not.toContain('/app/dist/service.js');
    });

    it('blocks static file symlinks escaping staticDir, symlink components under assets/, and escaping SPA index.html symlinks', async () => {
      const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-outside-secret-'));
      const symStaticDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-sym-static-'));
      try {
        const outsideSecret = path.join(outsideDir, 'secret.txt');
        await writeFile(outsideSecret, 'TOP_SECRET_OUTSIDE_DATA');

        await writeFile(path.join(symStaticDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
        await writeFile(path.join(symStaticDir, 'legit.js'), 'console.log("ok");');
        await mkdir(path.join(symStaticDir, 'assets'), { recursive: true });
        await symlink(outsideSecret, path.join(symStaticDir, 'escape.txt'));
        await symlink(path.join(symStaticDir, 'legit.js'), path.join(symStaticDir, 'assets', 'linked.js'));

        const symServer = await startVellumServer({
          store,
          auth: createLocalDevAuthResolver(),
          staticDir: symStaticDir,
        });
        try {
          const escapeRes = await fetch(`${symServer.url}/escape.txt`);
          expect(escapeRes.status).toBe(403);
          expect(await escapeRes.text()).not.toContain('TOP_SECRET_OUTSIDE_DATA');

          const assetSymRes = await fetch(`${symServer.url}/assets/linked.js`);
          expect(assetSymRes.status).toBe(403);

          // Now replace index.html with a symlink escaping staticDir and verify SPA fallback is blocked
          await rm(path.join(symStaticDir, 'index.html'));
          await symlink(outsideSecret, path.join(symStaticDir, 'index.html'));
          const spaFallbackRes = await fetch(`${symServer.url}/spaces/personal-lab/overview`);
          expect(spaFallbackRes.status).toBe(403);
          expect(await spaFallbackRes.text()).not.toContain('TOP_SECRET_OUTSIDE_DATA');
        } finally {
          await symServer.close();
        }
      } finally {
        await rm(symStaticDir, { recursive: true, force: true });
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('returns 403 Forbidden (never 404/500) for disallowed non-existent spaces even when appendAudit throws', async () => {
      const append = store.appendAudit.bind(store);
      const audit = vi.spyOn(store, 'appendAudit').mockImplementation(async (entry) => {
        if (entry.spaceId === 'space_does_not_exist') {
          throw new Error('Space not found: space_does_not_exist');
        }
        return append(entry);
      });
      try {
        const res = await get('/api/spaces/space_does_not_exist/overview', READER_TOKEN);
        expect(res.status).toBe(403);

        const mcpRes = await callMcpTool<ToolError>(READER_TOKEN, 'kb_search', {
          spaceId: 'space_does_not_exist', query: 'probe',
        });
        expect(mcpRes.isError).toBe(true);
        expect(mcpRes.data.code).toBe('FORBIDDEN_SPACE');
      } finally {
        audit.mockRestore();
      }
    });

    it('rejects unknown extra keys via strict Zod schemas, overlong why strings, and invalid ISO-8601 timestamps', async () => {
      // Unknown extra key on kb_search must be rejected
      const extraKeyRes = await toolRequest(OWNER_TOKEN, 'kb_search', { query: 'Vellum', unexpectedExtraKey: 'boom' });
      expect(extraKeyRes.status).toBe(200);
      expect(extraKeyRes.body.result?.isError).toBe(true);

      const longWhyRes = await toolRequest(OWNER_TOKEN, 'kb_add_source', {
        title: 'Long Why Test', content: 'Some content', why: 'x'.repeat(2049),
      });
      expect(longWhyRes.body.result?.isError).toBe(true);
      expect(JSON.stringify(longWhyRes.body)).toContain('2048');

      // Invalid ISO-8601 timestamp on kb_list_changes & audit_query must be rejected
      const badSinceRes = await toolRequest(OWNER_TOKEN, 'kb_list_changes', { since: 'not-a-valid-date' });
      expect(badSinceRes.body.result?.isError).toBe(true);

      const badAuditSince = await main('/audit?since=not-a-timestamp');
      expect(badAuditSince.status).toBe(400);

      // Unknown extra key on REST POST body must return 400
      const extraRestBody = await post(sources, {
        title: 'Strict REST Test', content: 'Body text', why: 'testing strict schema', rogueField: 123,
      });
      expect(extraRestBody.status).toBe(400);
    });

    it('enforces Content-Type: application/json (415) on REST JSON POST routes and same-origin checks on mutations', async () => {
      const wrongContentType = await post(sources, { title: 'x', content: 'y', why: 'z' }, { 'Content-Type': 'text/plain' });
      expect(wrongContentType.status).toBe(415);

      const crossOriginRest = await post(sources, { title: 'x', content: 'y', why: 'z' }, { Origin: 'https://evil.example' });
      expect(crossOriginRest.status).toBe(403);

      const crossOriginMcp = await post('/mcp', listTools, { Origin: 'https://evil.example' });
      expect(crossOriginMcp.status).toBe(403);

      // Same-origin Origin header is permitted
      const sameOriginRest = await post(sources, {
        title: 'Same Origin Source', content: 'Allowed same-origin browser mutation.', why: 'verify same-origin passes',
      }, { Origin: server.url });
      expect(sameOriginRest.status).toBe(201);

      // GET /auth/providers returns enabled providers
      const providersRes = await fetch(`${server.url}/auth/providers`);
      expect(providersRes.status).toBe(200);
      expect(await providersRes.json()).toEqual({ enabledProviders: ['microsoft', 'google'] });
    });

    it('infra/local-dev.mjs fails fast without VELLUM_LOCAL_DEV=1 and refuses non-loopback HOST', async () => {
      const scriptPath = path.join(REPO_ROOT, 'infra', 'local-dev.mjs');

      // Missing VELLUM_LOCAL_DEV=1
      await expect(
        execFileAsync(process.execPath, [scriptPath], {
          env: { ...process.env, VELLUM_LOCAL_DEV: '', HOST: '127.0.0.1' },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('VELLUM_LOCAL_DEV=1'),
      });

      // Non-loopback HOST
      await expect(
        execFileAsync(process.execPath, [scriptPath], {
          env: { ...process.env, VELLUM_LOCAL_DEV: '1', HOST: '0.0.0.0' },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('non-loopback HOST'),
      });
    });
  });
}
