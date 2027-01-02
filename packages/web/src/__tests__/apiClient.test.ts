import { describe, expect, it, vi } from 'vitest';
import type { PrincipalContext } from '@vellum/core';
import { ApiHttpError, ServerUnreachableError, VellumApiClient } from '../api/client';
import { combineSignals, NonJsonResponse, parseResponse } from '../api/http';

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
  trustedDirectAdd: true,
};

describe('VellumApiClient live-mode integrity, auth, and error propagation', () => {
  it('lists connections and sends CSRF-protected grants and revoke requests to the encoded ID', async () => {
    const connection = { connectionId: 'conn_space/a', name: 'Sample client' };
    const path = '/api/connections/conn_space%2Fa';
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/health') return jsonResponse({ ok: true });
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
      if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'proof' });
      if (url === '/api/connections') return jsonResponse({ connections: [connection] });
      if (url === path || url === path + '/revoke') return jsonResponse({ connection });
      return jsonResponse({ principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft' } });
    });
    const client = new VellumApiClient({ fetchImpl });
    await client.initSession();
    await expect(client.listConnections()).resolves.toEqual([connection]);
    expect(fetchImpl).toHaveBeenCalledWith('/api/connections', expect.objectContaining({ credentials: 'same-origin' }));
    const grants = { name: 'Sample client', spacePermissions: { 'personal-lab': 'write' as const } };
    await expect(client.updateConnectionGrants(connection.connectionId, grants)).resolves.toEqual(connection);
    await expect(client.revokeConnection(connection.connectionId, 'Retired')).resolves.toEqual(connection);
    for (const [url, method, payload] of [[path, 'PATCH', grants], [path + '/revoke', 'POST', { why: 'Retired' }]]) {
      expect(fetchImpl).toHaveBeenCalledWith(url, expect.objectContaining({
        method, body: JSON.stringify(payload), headers: expect.objectContaining({ 'X-CSRF-Token': 'proof' }),
      }));
    }
  });

  it('reports an unreachable server as offline and never substitutes the sample study', async () => {
    let online = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (!online) throw new TypeError('fetch failed');
      if (input === '/health') return jsonResponse({ ok: true });
      return jsonResponse({ authenticated: false });
    });
    const client = new VellumApiClient({ fetchImpl });
    await expect(client.initSession()).rejects.toBeInstanceOf(ServerUnreachableError);
    await expect(client.listSpaces()).rejects.toThrow();
    // Retry probes again and reaches the recovered server.
    online = true;
    await expect(client.initSession()).resolves.toMatchObject({ mode: 'live' });
  });

  it('reports a health probe that times out as offline', async () => {
    vi.useFakeTimers();
    try {
      const client = new VellumApiClient({
        fetchImpl: (_url, init) => new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
        }),
      });
      const result = client.initSession().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await result).toBeInstanceOf(ServerUnreachableError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a server lost between the health probe and the session as offline', async () => {
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health') return jsonResponse({ ok: true });
        throw new TypeError('connection lost');
      },
    });
    await expect(client.initSession()).rejects.toBeInstanceOf(ServerUnreachableError);
  });

  it('opens the sample study only on request, without touching the network', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    const client = new VellumApiClient({ fetchImpl, forceDemo: true });
    await expect(client.initSession()).resolves.toMatchObject({ mode: 'synthetic', authenticated: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['HTTP 401', () => jsonResponse({ error: 'Authentication required' }, 401), true],
    ['HTTP 403', () => jsonResponse({ error: 'Forbidden' }, 403), false],
    ['HTTP 500', () => jsonResponse({ error: 'Broken' }, 500), false],
    ['a network failure', (): Response => { throw new TypeError('offline'); }, false],
  ])('on sign-out %s ends the session: %#', async (_label, logout, signedOut) => {
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health') return jsonResponse({ ok: true });
        if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
        if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'proof' });
        if (url === '/auth/logout') return logout();
        if (url === '/api/spaces') return jsonResponse([]);
        return jsonResponse({ principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft' } });
      },
    });
    await client.initSession();
    await vi.waitFor(() => expect(client.getCsrfToken()).toBe('proof'));
    const before = client.listSpaces().then(() => 'delivered', () => 'discarded');
    await expect(client.logout()).resolves.toMatchObject({ ok: signedOut, mode: 'live' });
    expect(client.getCsrfToken()).toBe(signedOut ? null : 'proof');
    await before;
  });

  // The hosted auth resolver answers a rejected sign-out with an HTML recovery page.
  const refused = () => new Response('<!doctype html><title>Sign in</title>', {
    status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });

  it.each([
    ['session 401', () => jsonResponse({ error: 'Authentication required' }, 401), true],
    ['signed-out session', () => jsonResponse({ authenticated: false }), true],
    ['active session', () => jsonResponse({ authenticated: true }), false],
    ['session 403', () => jsonResponse({ error: 'Forbidden' }, 403), false],
    ['session 500', () => jsonResponse({ error: 'Broken' }, 500), false],
    ['session page', refused, false],
    ['network failure', (): Response => { throw new TypeError('offline'); }, false],
  ])('on a refused sign-out checks the session: %s', async (_label, probe, signedOut) => {
    let loggingOut = false;
    let release!: (res: Response) => void;
    const held = new Promise<Response>((done) => { release = done; });
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health') return jsonResponse({ ok: true });
        if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
        if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'proof' });
        if (url === '/auth/logout') { loggingOut = true; return refused(); }
        if (url === '/api/spaces') return held;
        if (loggingOut) return probe();
        return jsonResponse({ authenticated: true, principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft' } });
      },
    });
    await client.initSession();
    await vi.waitFor(() => expect(client.getCsrfToken()).toBe('proof'));
    const before = client.listSpaces().then(() => 'delivered', () => 'discarded');
    await expect(client.logout()).resolves.toMatchObject(
      signedOut ? { ok: true, mode: 'live' } : { ok: false, mode: 'live', error: 'HTTP 403' },
    );
    expect(client.getCsrfToken()).toBe(signedOut ? null : 'proof');
    release(jsonResponse([]));
    await expect(before).resolves.toBe(signedOut ? 'discarded' : 'delivered');
  });

  it('gives up on an unanswered session check after three seconds and stays signed in', async () => {
    vi.useFakeTimers();
    try {
      let loggingOut = false;
      const client = new VellumApiClient({
        fetchImpl: async (url, init) => {
          if (url === '/auth/logout') { loggingOut = true; return refused(); }
          if (url === '/api/auth/session' && loggingOut) {
            return new Promise<Response>((_, reject) => {
              init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
            });
          }
          return jsonResponse({
            ok: true, csrfToken: 'proof', principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft' },
          });
        },
      });
      await client.initSession();
      await vi.advanceTimersByTimeAsync(0);
      const settled = vi.fn();
      void client.logout().then(settled);
      await vi.advanceTimersByTimeAsync(2999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
      expect(client.getCsrfToken()).toBe('proof');
    } finally {
      vi.useRealTimers();
    }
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
      hideReads: true,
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
    expect(auditUrl).toContain('hideReads=true');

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
    spaceId: 'bay / 4', file,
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
        file, title: input.title, why: input.why, autoEnqueue: 'false',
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

  it('does not mistake a network failure for permission to save locally', async () => {
    const client = new VellumApiClient({ fetchImpl: async () => { throw new TypeError('Offline'); } });
    await expect(client.initSession()).rejects.toBeInstanceOf(ServerUnreachableError);
    await expect(client.uploadFileSource({ ...input, spaceId: 'personal-lab' })).rejects.toThrow();
    await expect(client.addSource({ spaceId: 'personal-lab', title: 'T', content: 'C', why: 'W' })).rejects.toThrow();
  });
});

describe('Live session transitions and request lifetime', () => {
  const session = { authenticated: true, principal: LIVE_PRINCIPAL };
  const live = async (route: (url: string, init: RequestInit) => Response | Promise<Response>) => {
    const client = new VellumApiClient({
      fetchImpl: async (url, init) => {
        if (url === '/health') return jsonResponse({ ok: true });
        if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
        if (url === '/api/auth/session') return jsonResponse(session);
        if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'form-proof' });
        return route(String(url), init!);
      },
    });
    await client.initSession();
    return client;
  };

  it.each([400, 401, 403, 404, 500])('treats HTTP %i at health as a server and propagates data errors', async status => {
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/api/auth/session') return jsonResponse(session);
        if (url === '/auth/providers' || url === '/auth/csrf') return jsonResponse({});
        return jsonResponse({ message: 'Unavailable' }, status);
      },
    });
    await expect(client.initSession()).resolves.toMatchObject({ mode: 'live', authenticated: true });
    await expect(client.listSpaces()).rejects.toMatchObject({ status, message: 'HTTP ' + status + ': Unavailable' });
    expect(client.getMode()).toBe('live');
  });

  it.each([400, 403, 404, 500])('reports session HTTP %i instead of inventing a signed-out user', async status => {
    const client = new VellumApiClient({
      fetchImpl: async url => url === '/api/auth/session' ? jsonResponse({}, status) : jsonResponse({ ok: true }),
    });
    await expect(client.initSession()).rejects.toMatchObject({ status });
    expect(client.getMode()).toBe('live');
  });

  it('uses provider configuration and token summaries from their respective endpoints', async () => {
    const tokens = [{ label: 'Survey client', connectionId: 'survey' }];
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health') return jsonResponse({ ok: true });
        if (url === '/auth/providers') return jsonResponse({ providers: [
          'GOOGLE', { provider: 'apple', configured: true }, { provider: 'microsoft', configured: false },
        ] });
        return jsonResponse({ ...session, providers: [], tokens });
      },
    });
    const info = await client.initSession();
    expect(info.tokens).toEqual(tokens);
    expect(info.providers.filter(p => p.configured).map(p => p.provider)).toEqual(['google', 'apple']);
  });

  it('encodes search filters, relays cancellation to fetch and cleans up after completion', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    let observed: AbortSignal | undefined;
    const client = await live((url, init) => {
      expect(url).toBe('/api/spaces/sea%2Fport/search?q=salt+%26+lime&kinds=source%2Cclaim&limit=7');
      expect(new Headers(init.headers).has('X-CSRF-Token')).toBe(false);
      observed = init.signal!;
      controller.abort();
      return jsonResponse({ hits: [] });
    });
    try {
      await expect(client.search('sea/port', 'salt & lime', {
        kinds: ['source', 'claim'], limit: 7, signal: controller.signal,
      })).rejects.toMatchObject({ name: 'AbortError' });
      expect(observed?.aborted).toBe(true);
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally {
      remove.mockRestore();
    }
  });

  it('clears completed timers and interrupts a pending search at five seconds', async () => {
    vi.useFakeTimers();
    try {
      const client = await live((url, init) => {
        if (url.endsWith('/overview')) return jsonResponse({});
        return new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        });
      });
      await client.getOverview('sea');
      expect(vi.getTimerCount()).toBe(0);
      const result = client.search('sea', 'rain').catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(4999);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(await result).toMatchObject({ message: 'Request timed out', name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes Markdown and trims form fields without setting a multipart Content-Type', async () => {
    const client = await live(async (_url, init) => {
      const form = init.body as FormData;
      const file = form.get('file') as File;
      expect(file.type).toBe('text/markdown');
      expect(await file.text()).toBe('# Log');
      expect(form.get('title')).toBe('log.md');
      expect(form.get('why')).toBe('Archive');
      expect(form.get('autoEnqueue')).toBe('true');
      expect(new Headers(init.headers).has('Content-Type')).toBe(false);
      return jsonResponse({}, 201);
    });
    await client.uploadFileSource({
      spaceId: 'sea', file: new File(['# Log'], 'log.md'), title: '  ', why: ' Archive ',
    });
  });

  it('drops demo changes at logout, even when a new study opens on the same client', async () => {
    const client = new VellumApiClient({ forceDemo: true });
    await client.initSession();
    const spaceId = 'personal-lab';
    const { source } = await client.addSource({ spaceId, title: 'Draft', content: 'New note', why: 'Memo' });
    await client.logout();
    await client.initSession();
    expect(await client.getSource(spaceId, source.id)).toBeNull();
  });
});

describe('Session races', () => {
  it('does not let a late offline probe replace a newer live session', async () => {
    let offline!: () => void;
    const delayed = new Promise<Response>((_, reject) => { offline = () => reject(new TypeError('offline')); });
    let probes = 0;
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health') return ++probes === 1 ? delayed : jsonResponse({ ok: true });
        if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
        return jsonResponse({ authenticated: false }, 401);
      },
    });
    const old = client.initSession();
    await expect(client.initSession()).resolves.toMatchObject({ mode: 'live', authenticated: false });
    offline();
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.getMode()).toBe('live');
  });

  it('does not publish a canceled session when the optional provider lookup completes last', async () => {
    const controller = new AbortController();
    let finish!: () => void;
    const providers = new Promise<Response>(resolve => {
      finish = () => resolve(jsonResponse({ enabledProviders: [] }));
    });
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health') return jsonResponse({ ok: true });
        if (url === '/auth/providers') return providers;
        setImmediate(() => { controller.abort(); finish(); });
        return jsonResponse({ authenticated: false });
      },
    });
    await expect(client.initSession(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('ignores an old CSRF prefetch after a successful logout', async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>(done => { resolve = done; });
    let requests = 0;
    const client = new VellumApiClient({
      fetchImpl: async url => {
        if (url === '/health' || url === '/auth/logout') return jsonResponse({ ok: true });
        if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
        if (url === '/auth/csrf') return ++requests === 1 ? pending : jsonResponse({ csrfToken: 'fresh' });
        return jsonResponse({ principal: LIVE_PRINCIPAL });
      },
    });
    await client.initSession();
    await expect(client.logout()).resolves.toMatchObject({ ok: true });
    resolve(jsonResponse({ csrfToken: 'old' }));
    await new Promise(done => setTimeout(done, 0));
    expect(client.getCsrfToken()).toBeNull();
  });

  it.each([
    () => jsonResponse({ ok: false }),
    () => new Response('not JSON', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('maintenance', { headers: { 'Content-Type': 'text/html' } }),
  ])('does not display a synthetic study for a malformed or unhealthy response %#', async response => {
    const client = new VellumApiClient({ fetchImpl: async () => response() });
    await expect(client.initSession()).rejects.toThrow();
  });
});

it('keeps an HTTP status even when the error response stream is interrupted', async () => {
  const client = new VellumApiClient({
    fetchImpl: async url => {
      if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
      if (url === '/api/auth/session') return jsonResponse({ authenticated: false }, 401);
      const stream = new ReadableStream({ start(controller) { controller.error(new TypeError('connection reset')); } });
      return new Response(stream, { status: 500 });
    },
  });
  await expect(client.initSession()).resolves.toMatchObject({ mode: 'live', authenticated: false });
  await expect(client.listSpaces()).rejects.toMatchObject({ name: 'ApiHttpError', status: 500, message: 'HTTP 500' });
});

it.each(['<title>Vellum — Study</title>', '<title>Vellum — Down for maintenance</title>'])(
  'treats the HTML page %s on /health as offline, not as a demo request', async page => {
    const fetchImpl = vi.fn(async () => new Response(page, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }));
    const client = new VellumApiClient({ fetchImpl });
    await expect(client.initSession()).rejects.toBeInstanceOf(ServerUnreachableError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  },
);

it('posts space creation with the browser session CSRF token and surfaces conflicts', async () => {
  const space = { spaceId: 'new-library', name: 'New library' };
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
    if (url === '/health') return jsonResponse({ ok: true });
    if (url === '/api/auth/session') return jsonResponse({
      authenticated: true,
      principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft', allowedSpaces: ['*'], scopes: ['admin'] },
    });
    if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'fixture-proof' });
    if (url === '/api/spaces') return jsonResponse({ space }, 201);
    return jsonResponse({}, 404);
  });
  const client = new VellumApiClient({ fetchImpl });
  await client.initSession();
  await expect(client.createSpace({ name: space.name })).resolves.toEqual(space);
  expect(fetchImpl).toHaveBeenCalledWith('/api/spaces', expect.objectContaining({
    method: 'POST', credentials: 'same-origin', body: JSON.stringify({ name: space.name }),
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture-proof' },
  }));
  fetchImpl.mockResolvedValueOnce(jsonResponse({ error: 'Space already exists' }, 409));
  await expect(client.createSpace({ name: space.name })).rejects.toMatchObject({ status: 409 });
});

it('undoes a commit with CSRF proof, and returns a dependency refusal as a result', async () => {
  const refusal = {
    workItemId: 'job/a', undone: false, code: 'DEPENDENT_WORK', dependentWorkItemIds: ['job-b'],
    dependentEntityIds: [], dependentClaimIds: [], dependentLinkIds: [], dependentReviewIds: [], dependentDirectiveIds: [],
  };
  const success = { workItemId: 'job/a', undone: true, idempotentReplay: false, auditEntryId: 'aud-9' };
  const path = '/api/spaces/personal-lab/work/job%2Fa/undo';
  let answer = () => jsonResponse(success);
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    if (url === '/health') return jsonResponse({ ok: true });
    if (url === '/auth/providers') return jsonResponse({ enabledProviders: [] });
    if (url === '/auth/csrf') return jsonResponse({ csrfToken: 'proof' });
    if (url === path) return answer();
    return jsonResponse({ principal: { ...LIVE_PRINCIPAL, authMethod: 'microsoft' } });
  });
  const client = new VellumApiClient({ fetchImpl });
  await client.initSession();
  const undo = () => client.undoWorkCommit('personal-lab', 'job/a', 'Bad import');
  await expect(undo()).resolves.toEqual(success);
  expect(fetchImpl).toHaveBeenCalledWith(path, expect.objectContaining({
    method: 'POST', body: JSON.stringify({ why: 'Bad import' }),
    headers: expect.objectContaining({ 'X-CSRF-Token': 'proof' }),
  }));
  answer = () => jsonResponse(refusal, 409);
  await expect(undo()).resolves.toEqual(refusal);
  // Any other conflict is still an error.
  answer = () => jsonResponse({ error: 'Space changed' }, 409);
  await expect(undo()).rejects.toMatchObject({ status: 409, message: 'HTTP 409: Space changed' });
});

it('combineSignals skips setTimeout when externalSignal is already aborted and parseResponse handles case-insensitive JSON', () => {
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  try {
    const preAborted = new AbortController();
    const reason = new DOMException('Already cancelled', 'AbortError');
    preAborted.abort(reason);
    const { signal, cleanup } = combineSignals(10_000, preAborted.signal);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    cleanup();
  } finally {
    setTimeoutSpy.mockRestore();
  }

  const okRes = new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'Application/JSON; charset=utf-8' } });
  expect(parseResponse(okRes, 'Application/JSON; charset=utf-8', '{"ok":true}')).toEqual({ ok: true });
  expect(parseResponse(okRes, 'Application/JSON', '')).toEqual({});
  expect(() => parseResponse(okRes, 'application/json', '{truncated')).toThrow(SyntaxError);
  expect(() => parseResponse(okRes, 'text/html', '<html></html>')).toThrow(NonJsonResponse);
});
