import { describe, expect, it, vi } from 'vitest';
import type { PrincipalContext } from '@vellum/core';
import { ApiHttpError, VellumApiClient } from '../api/client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

const LIVE_PRINCIPAL: PrincipalContext = {
  tenantId: 'tenant_live',
  principalId: 'principal_mason',
  displayName: 'Mason Allen',
  authMethod: 'api_token',
  connectionId: 'conn_web',
  allowedSpaces: ['personal-lab'],
  scopes: ['read', 'read_sources', 'add_source', 'review_decide', 'queue_read', 'queue_admin', 'audit_read'],
  maxSensitivity: 'embargoed',
  trustedDirectAdd: true,
};

describe('VellumApiClient live-mode integrity, auth, and error propagation', () => {
  it('enters synthetic mode ONLY when /health fails with a network error or forceDemo is true', async () => {
    const unreachableFetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const offlineClient = new VellumApiClient({ fetchImpl: unreachableFetch as unknown as typeof fetch });
    const offlineSession = await offlineClient.initSession();
    expect(offlineClient.getMode()).toBe('synthetic');
    expect(offlineSession.mode).toBe('synthetic');
    expect(offlineSession.authenticated).toBe(true);

    const demoFetch = vi.fn(async () => jsonResponse({ ok: true }));
    const demoClient = new VellumApiClient({
      fetchImpl: demoFetch as unknown as typeof fetch,
      forceDemo: true,
    });
    const demoSession = await demoClient.initSession();
    expect(demoClient.getMode()).toBe('synthetic');
    expect(demoSession.mode).toBe('synthetic');
    expect(demoFetch).not.toHaveBeenCalled();
  });

  it('reprobes after a cancelled mount without activating the synthetic store', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (input === '/health') return jsonResponse({ ok: true });
      if (input === '/auth/providers') return jsonResponse({ enabledProviders: [] });
      return jsonResponse({ authenticated: false });
    });
    const client = new VellumApiClient({ fetchImpl });
    const cancelled = client.initSession(controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(client.initSession()).resolves.toMatchObject({ mode: 'live', authenticated: false });
    expect(fetchImpl.mock.calls.filter(([url]) => url === '/health')).toHaveLength(2);
  });

  it('represents HTTP 401 from /api/auth/session as explicit signed-out state in live mode and loads real providers', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/health') return jsonResponse({ ok: true, mode: 'live' });
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: ['microsoft', 'google'] });
      if (url === '/api/auth/session') return jsonResponse({ error: 'Authentication required' }, 401);
      return jsonResponse({ error: 'Unexpected route' }, 404);
    });

    const client = new VellumApiClient({ fetchImpl: fetchMock as unknown as typeof fetch });
    const session = await client.initSession();

    expect(client.getMode()).toBe('live');
    expect(session.mode).toBe('live');
    expect(session.authenticated).toBe(false);
    expect(session.principal).toBeNull();
    expect(session.tokens).toEqual([]);
    expect(session.providers.find((p) => p.provider === 'microsoft')?.configured).toBe(true);
    expect(session.providers.find((p) => p.provider === 'google')?.configured).toBe(true);
    expect(session.providers.find((p) => p.provider === 'apple')?.configured).toBe(false);
  });

  it('returns real principal authMethod and omits fake synthetic tokens in live mode', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/health') return jsonResponse({ ok: true, mode: 'local-synthetic' });
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: ['microsoft'] });
      if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'csrf_test_123' });
      if (url === '/api/auth/session') {
        return jsonResponse({
          authenticated: true,
          principal: LIVE_PRINCIPAL,
          enabledProviders: ['microsoft'],
          allowedSpaces: ['personal-lab'],
        });
      }
      return jsonResponse({ error: 'Unexpected' }, 404);
    });

    const client = new VellumApiClient({ fetchImpl: fetchMock as unknown as typeof fetch });
    const session = await client.initSession();

    expect(client.getMode()).toBe('live');
    expect(session.authenticated).toBe(true);
    expect(session.principal?.authMethod).toBe('api_token');
    expect(session.tokens).toEqual([]);
    expect(session.providers.find((p) => p.provider === 'microsoft')?.configured).toBe(true);
    expect(session.providers.find((p) => p.provider === 'google')?.configured).toBe(false);
  });

  it('NEVER silently falls back to synthetic mode on HTTP 400/401/403/404/500 errors once in live mode', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/health') return jsonResponse({ ok: true });
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
      if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'csrf_abc' });
      if (url === '/api/auth/session') {
        return jsonResponse({ authenticated: true, principal: LIVE_PRINCIPAL, enabledProviders: [] });
      }
      if (url.includes('/search')) return jsonResponse({ error: "Query parameter 'q' is required" }, 400);
      if (url.includes('/sources')) return jsonResponse({ error: 'Forbidden: missing add_source' }, 403);
      if (url.includes('/reviews/')) return jsonResponse({ error: 'Review not found' }, 404);
      if (url.includes('/requeue')) return jsonResponse({ error: 'Internal server error' }, 500);
      if (url.includes('/overview')) return jsonResponse({ error: 'Authentication required' }, 401);
      return jsonResponse({ error: 'Not found' }, 404);
    });

    const client = new VellumApiClient({ fetchImpl: fetchMock as unknown as typeof fetch });
    await client.initSession();
    expect(client.getMode()).toBe('live');

    await expect(client.search('personal-lab', '')).rejects.toMatchObject({ status: 400 });
    expect(client.getMode()).toBe('live');

    await expect(
      client.addSource({
        spaceId: 'personal-lab',
        title: 'Draft title',
        content: 'Draft body',
        why: 'Draft rationale',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(client.getMode()).toBe('live');

    await expect(
      client.resolveReview('personal-lab', 'rev-99', { optionId: 'accept', why: 'test' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(client.getMode()).toBe('live');

    await expect(client.requeueWorkItem('personal-lab', 'wrk-1', 'retry')).rejects.toMatchObject({
      status: 500,
    });
    expect(client.getMode()).toBe('live');

    await expect(client.getOverview('personal-lab')).rejects.toBeInstanceOf(ApiHttpError);
    expect(client.getMode()).toBe('live');
  });

  it('forwards all Audit Explorer filters & cursor to /api/spaces/:spaceId/audit and sends CSRF on logout without faking sign-out on error', async () => {
    const requestedUrls: string[] = [];
    let logoutStatus = 500;
    let lastLogoutHeaders: Record<string, string> | undefined;
    let lastAddSourceBody: string | undefined;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === '/health') return jsonResponse({ ok: true });
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: ['microsoft'] });
      if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'csrf_live_tok' });
      if (url === '/api/auth/session') {
        return jsonResponse({ authenticated: true, principal: LIVE_PRINCIPAL, enabledProviders: ['microsoft'] });
      }
      if (url.startsWith('/api/spaces/personal-lab/audit')) {
        return jsonResponse({ entries: [], nextCursor: '50', totalMatched: 72 });
      }
      if (url === '/api/spaces/personal-lab/sources' && init?.method === 'POST') {
        lastAddSourceBody = String(init.body ?? '');
        return jsonResponse({
          source: { id: 'src-1', title: 'Test' },
          idempotentReplay: false,
          auditEntryId: 'aud-1',
        }, 201);
      }
      if (url === '/auth/logout') {
        lastLogoutHeaders = init?.headers as Record<string, string>;
        if (logoutStatus >= 400) {
          return jsonResponse({ error: 'Logout temporarily unavailable' }, logoutStatus);
        }
        return jsonResponse({ ok: true }, 200);
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    const client = new VellumApiClient({ fetchImpl: fetchMock as unknown as typeof fetch });
    await client.initSession();

    const audit = await client.queryAudit({
      spaceId: 'personal-lab',
      action: 'review.resolve',
      connectionId: 'conn_web',
      text: 'grid',
      subjectId: 'rev-01',
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-31T23:59:59.999Z',
      limit: 50,
      cursor: '25',
    });
    expect(audit.totalMatched).toBe(72);
    expect(audit.nextCursor).toBe('50');
    const auditUrl = requestedUrls.find((u) => u.includes('/audit'))!;
    expect(auditUrl).toContain('action=review.resolve');
    expect(auditUrl).toContain('connectionId=conn_web');
    expect(auditUrl).toContain('text=grid');
    expect(auditUrl).toContain('subjectId=rev-01');
    expect(auditUrl).toContain('since=2026-12-01T00%3A00%3A00.000Z');
    expect(auditUrl).toContain('until=2026-12-31T23%3A59%3A59.999Z');
    expect(auditUrl).toContain('cursor=25');

    // Verify addSource strips spaceId from strict JSON body
    await client.addSource({
      spaceId: 'personal-lab',
      title: 'Test Source',
      content: 'Verbatim body',
      why: 'Test rationale',
    });
    expect(JSON.parse(lastAddSourceBody!)).not.toHaveProperty('spaceId');

    // Failed logout must report ok: false with error (never fake sign-out)
    const failedLogout = await client.logout();
    expect(failedLogout.ok).toBe(false);
    expect(failedLogout.error).toContain('500');
    expect(lastLogoutHeaders?.['X-CSRF-Token']).toBe('csrf_live_tok');

    // Successful logout clears csrf token and returns ok: true
    logoutStatus = 200;
    const okLogout = await client.logout();
    expect(okLogout.ok).toBe(true);
    expect(client.getCsrfToken()).toBeNull();
  });
});

describe('File upload transport', () => {
  const file = new File(['# Pier log\n'], 'berth.md', { type: 'text/markdown' });
  const input = {
    spaceId: 'bay / 4', file, sensitivity: 'confidential' as const,
    why: 'Preserve the pier log.', title: 'Pier record', autoEnqueue: false,
  };

  async function session(post: (req: RequestInit) => Response, csrfStatus = 200) {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/health') return jsonResponse({ ok: true });
      if (url === '/api/auth/session') {
        return jsonResponse({ authenticated: true, principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft' } });
      }
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: ['microsoft'] });
      if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'cookie-session-token' }, csrfStatus);
      if (url === '/api/spaces/bay%20%2F%204/files') return post(init!);
      throw new Error('Unexpected route ' + url);
    });
    const client = new VellumApiClient({ fetchImpl });
    await client.initSession();
    return { client, fetchImpl };
  }

  it('sends the exact file and metadata, cookie credentials and CSRF with a browser-generated boundary', async () => {
    const result = { source: { id: 'src-9' }, auditEntryId: 'aud-8', idempotentReplay: false };
    const { client, fetchImpl } = await session((req) => {
      expect(req.method).toBe('POST');
      expect(req.credentials).toBe('same-origin');
      const headers = new Headers(req.headers);
      expect(headers.get('X-CSRF-Token')).toBe('cookie-session-token');
      expect(headers.has('Content-Type')).toBe(false);
      expect(req.body).toBeInstanceOf(FormData);
      expect(Object.fromEntries(req.body as FormData)).toEqual({
        file, title: input.title, sensitivity: input.sensitivity, why: input.why, autoEnqueue: 'false',
      });
      expect((req.body as FormData).get('file')).toBe(file);
      return jsonResponse(result, 201);
    });
    await expect(client.uploadFileSource(input)).resolves.toEqual(result);
    expect(fetchImpl.mock.calls.some(([url, init]) => url === '/auth/csrf' &&
      (init?.method ?? 'GET') === 'GET' && init?.credentials === 'same-origin')).toBe(true);
    const path = '/api/spaces/bay%20%2F%204/sources/src%23a%2Fb/file';
    expect(client.getSourceFileUrl(input.spaceId, 'src#a/b')).toBe(path);
    expect(client.getSourceFileUrl(input.spaceId, 'src#a/b', true)).toBe(path + '?disposition=inline');
  });

  it.each([400, 401, 403, 413, 415, 500, 503])('preserves HTTP %i without a synthetic write', async (status) => {
    const { client } = await session(() => jsonResponse({ error: 'Upload rejected' }, status));
    await expect(client.uploadFileSource(input)).rejects.toMatchObject({
      name: 'ApiHttpError', message: `HTTP ${status}: Upload rejected`, status,
    });
    expect(client.getMode()).toBe('live');
  });

  it('does not post a cookie upload without a valid CSRF token', async () => {
    const post = vi.fn(() => jsonResponse({}));
    const { client } = await session(post, 403);
    await expect(client.uploadFileSource(input)).rejects.toMatchObject({ status: 403 });
    expect(post).not.toHaveBeenCalled();
    expect(client.getMode()).toBe('live');
  });

  it('does not mistake a network failure for permission to upload locally', async () => {
    const client = new VellumApiClient({ fetchImpl: async () => { throw new TypeError('Offline'); } });
    await client.initSession();
    await expect(client.uploadFileSource({ ...input, spaceId: 'personal-lab' })).rejects.toThrow(/Reconnect/);
  });
});
