import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { bindFeature } from '../../../../../specs/behavior/gherkin.js';
import { issueSession, signer } from '../../../../azure-store/src/auth/federatedAuth.js';
import { AzureSpaceStore } from '../../../../azure-store/src/azureSpaceStore.js';
import { createStaticBearerAuthResolver, startVellumServer } from '../../index.js';
import { base, otherSpace, principals, seedSurvey, spaceId, why } from '../securityFixture.js';
import {
  clients, origin, identity, png, text, createWorld, connectAgent, agentCall, searchPath, sourceInput,
  errors, browserWrite, browserSpace,
} from './contractWorld.js';
import { bindAgentSteps } from './agentSteps.js';

afterEach(() => { vi.restoreAllMocks(); });

it.each(['permission map', 'wildcard'] as const)('resolves MCP space IDs through Azure with a %s grant', async (grant) => {
  const store = new AzureSpaceStore(clients);
  const owner = { ...principals.alpha, allowedSpaces: ['*'] };
  for (const [id, principalId] of [[spaceId, owner.principalId], [otherSpace, 'another-owner']] as const) {
    await store.upsertSpace({
      tenantId: owner.tenantId, spaceId: id, name: id, ownerId: principalId, visibility: 'private',
      headSequence: 0, indexSequence: 0,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      members: [{ principalId, role: 'owner', addedAt: '2026-01-01T00:00:00Z', addedBy: principalId }],
    });
  }
  const principal = grant === 'permission map'
    ? { ...owner, spacePermissions: { [spaceId]: 'read' as const, [otherSpace]: 'none' as const } }
    : owner;
  const token = randomBytes(32).toString('base64url');
  const server = await startVellumServer({ store, auth: createStaticBearerAuthResolver({ [token]: principal }) });
  onTestFinished(server.close);
  const search = (id: string) => fetch(server.url + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'kb_search', arguments: { spaceId: id, query: 'survey' } },
    }),
  });
  const backendSearch = vi.spyOn(store, 'search');
  const appendAudit = vi.spyOn(store, 'appendAudit');
  for (const id of [spaceId, spaceId.toUpperCase()]) {
    const response = await search(id);
    expect(response.status).toBe(200);
    const { result } = await response.json() as { result: CallToolResult };
    expect(result.isError).toBeFalsy();
    expect(backendSearch).toHaveBeenLastCalledWith(expect.anything(), spaceId, 'survey', expect.anything());
  }
  for (const id of [otherSpace.toUpperCase(), 'missing-library']) {
    const failure = JSON.parse(await errors(await search(id)));
    expect(failure).toEqual({
      code: 'FORBIDDEN_SPACE', error: `Forbidden: retry with one of these granted spaces: ${spaceId}.`,
    });
    expect(appendAudit).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'auth.denied', spaceId: id, serverSeen: expect.objectContaining({ spaceId: id }),
    }));
  }
  expect(backendSearch).toHaveBeenCalledTimes(2);
});

bindFeature<ReturnType<typeof createWorld>>(new URL('../../../../../specs/behavior/08-mcp-and-http-contracts.feature', import.meta.url),
  bind => {
    bindAgentSteps(bind);
    bind('the agent asks and claims a question through MCP', async w => {
      const question = { kind: 'explore_suggestion', question: 'Should we survey the western shore?', why };
      const ask = (spaceId: string) => agentCall(w, 'kb_ask_question', { ...question, spaceId });
      await ask(spaceId);
      const { data } = await ask(otherSpace);
      const claim = (spaceId: string) => agentCall(w, 'kb_claim_question', { spaceId, reviewId: data.review.id, why });
      await claim(spaceId);
      await claim(otherSpace);
    });
    bind('both operations succeed only in the companion library', async w => {
      const [deniedAsk, asked, deniedClaim, claimed] = w.toolReplies.map(reply => reply.data);
      expect(deniedAsk.code).toBe('FORBIDDEN_SCOPE');
      expect(asked).toMatchObject({ status: 'created', review: { kind: 'explore_suggestion', spaceId: otherSpace } });
      expect(deniedClaim.code).toBe('FORBIDDEN_SCOPE');
      expect(claimed).toMatchObject({ review: { id: asked.review.id, claimedByConnectionId: principals.alpha.connectionId } });
    });
    bind('an agent has just connected with access to one space', async w => {
      await seedSurvey(w.lab.store, principals.alpha, 'case-study');
      await connectAgent(w, principals.alpha);
    });
    bind('the server instructions tell it to start with kb_start and explain lookup and the worker loop', w => {
      const instructions = w.agent!.getInstructions();
      for (const term of ['kb_start', 'kb_search', 'kb_evidence', 'kb_check_citations', 'queue_claim', 'queue_commit',
        'queue_fail', 'queue_heartbeat']) expect(instructions).toContain(term);
    });
    bind('the agent calls kb_start with no arguments', async w => { await agentCall(w, 'kb_start'); });
    bind('it learns its identity, its permission in that space and the open work and reviews there', w => {
      expect(w.toolReplies[0]!.data).toMatchObject({
        agent: { principalId: 'owner', connectionId: 'lab' },
        spaces: [{
          spaceId, displayName: 't_alpha ' + spaceId, permission: 'worker+companion', roleLabel: 'Worker + Companion',
          openWorkByType: { custom: { queued: 1, leased: 0, needsReview: 0 } }, openReviewCount: 1,
        }],
      });
    });
    bind('it can search without naming a space', async w => {
      const { data } = await agentCall(w, 'kb_search', { query: 'survey' });
      expect(data.spaceId).toBe(spaceId);
      expect(data.hits.length).toBeGreaterThan(0);
    });
    bind('an agent that can reach two spaces searches without naming one', async w => {
      await connectAgent(w, { ...principals.alpha, allowedSpaces: [spaceId, otherSpace] });
      await agentCall(w, 'kb_search', { query: 'survey' });
    });
    bind('it is told to retry with one of those two space IDs', w => {
      expect(w.toolReplies[0]!.data).toEqual({
        code: 'INVALID_INPUT',
        error: `spaceId is required because this connection can reach several spaces. Retry with one of: ${otherSpace}, ${spaceId}.`,
      });
    });
    bind('an agent whose membership is gone calls kb_start and searches without naming a space', async w => {
      await connectAgent(w, principals.outsider);
      await agentCall(w, 'kb_start');
      await agentCall(w, 'kb_search', { query: 'survey' });
    });
    bind('no space is listed or named', w => {
      const [started, search] = w.toolReplies;
      expect(started!.data.spaces).toEqual([]);
      expect(search!.data.code).toBe('FORBIDDEN_SPACE');
      for (const { text } of w.toolReplies) expect(text).not.toContain(spaceId);
      for (const { text } of w.toolReplies) expect(text).not.toContain(otherSpace);
    });
    bind('the agent searches the granted space using its stored ID and again using uppercase', async w => {
      await seedSurvey(w.lab.store, principals.alpha, 'case-study');
      w.responses = await Promise.all([spaceId, spaceId.toUpperCase()].map(id =>
        w.lab.rpc('alpha', 'kb_search', { spaceId: id, query: 'survey' })));
    });
    bind('both searches return the same results', async w => {
      const results = await Promise.all(w.responses.map(async response => {
        expect(response.status).toBe(200);
        const { result } = await response.json() as { result: CallToolResult };
        expect(result.isError).toBeFalsy();
        const [content] = result.content;
        if (content?.type !== 'text') throw new Error('Missing MCP search results');
        const data = JSON.parse(content.text);
        expect(data.hits.length).toBeGreaterThan(0);
        return data.hits;
      }));
      expect(results[0]).toEqual(results[1]);
    });
    bind('the agent searches a private space outside its grant and a nonexistent space', async w => {
      w.responses = await Promise.all([otherSpace.toUpperCase(), 'missing-library'].map(id =>
        w.lab.rpc('alpha', 'kb_search', { spaceId: id, query: 'survey' })));
    });
    bind('both refusals tell the agent to retry using only the granted space', async w => {
      for (const response of w.responses) {
        expect(JSON.parse(await errors(response))).toEqual({
          code: 'FORBIDDEN_SPACE', error: `Forbidden: retry with one of these granted spaces: ${spaceId}.`,
        });
      }
    });
    bind('the owner submits a search with {input} over {interface}', async (w, _, input, transport) => {
      const query = input === 'a blank query' ? '   ' : input === 'an oversized query' ? 'x'.repeat(4097) : 'survey';
      const limit = input === 'a zero page limit' ? 0 : input === 'an excessive limit' ? 201 : 1;
      const extra = input === 'an unknown field' ? { unexpected: 'value' } : {};
      w.expectedErrorStatus = transport === 'MCP' ? 200 : 400;
      w.response = transport === 'MCP'
        ? await w.lab.rpc('alpha', 'kb_search', { query, limit, ...extra })
        : await w.lab.request('alpha', searchPath({ q: query, limit: String(limit), ...extra } as Record<string, string>));
    });
    bind('the client receives a validation error without search results', async w => {
      expect(w.response!.status).toBe(w.expectedErrorStatus);
      expect(await errors(w.response!)).toMatch(/validation|invalid|required/i);
    });
    bind('an anonymous caller requests library data over {interface}', async (w, _, transport) => {
      w.response = transport === 'MCP'
        ? await fetch(w.lab.url + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
        : await fetch(w.lab.url + base + '/overview');
    });
    bind('the service requires authentication', async w => {
      expect(w.response!.status).toBe(401);
      expect(await errors(w.response!)).toMatch(/auth|credential|token/i);
    });
    bind('a read-only caller attempts to write, read original passages and inspect the audit log over {interface}',
      async (w, _, transport) => {
        const source = await seedSurvey(w.lab.store, principals.alpha, 'private-record');
        w.responses = transport === 'MCP' ? [
          await w.lab.rpc('reader', 'kb_add_source', sourceInput),
          await w.lab.rpc('reader', 'kb_get_source_passage', { sourceId: source.sourceId }),
          await w.lab.rpc('reader', 'audit_query'),
        ] : [
          await w.lab.request('reader', base + '/sources', sourceInput),
          await w.lab.request('reader', base + '/sources/' + source.sourceId + '/passage?why=' + encodeURIComponent(why)),
          await w.lab.request('reader', base + '/audit'),
        ];
        w.restrictedSource = source.sourceId;
        const missing = 'missing-source';
        const passage = (id: string) => transport === 'MCP'
          ? w.lab.rpc('beta', 'kb_get_source_passage', { sourceId: id })
          : w.lab.request('beta', base + '/sources/' + id + '/passage?why=' + encodeURIComponent(why));
        w.isolation.push([await passage(source.sourceId), await passage(missing)]);
      });
    bind('all three operations are denied', async w => {
      expect(w.responses).toHaveLength(3);
      for (const response of w.responses) {
        expect([200, 403]).toContain(response.status);
        expect(await errors(response)).toMatch(/missing required scope/i);
      }
    });
    bind('callers outside the tenant or the granted library request private data over {interface}', async (w, _, transport) => {
      const request = (space: string) => transport === 'MCP'
        ? w.lab.rpc('alpha', 'kb_search', { spaceId: space, query: 'survey' })
        : w.lab.request('alpha', searchPath({ q: 'survey' }, space));
      w.isolation.push([await request(otherSpace), await request('missing-library')]);
    });
    bind('their responses match requests for missing data', async w => {
      for (const [existing, missing] of w.isolation) {
        expect(existing.status).toBe(missing.status);
        const normalize = (body: string) => body.replace(otherSpace, 'library').replace('missing-library', 'library')
          .replace(w.restrictedSource, 'source').replace('missing-source', 'source');
        expect(normalize(await existing.text())).toEqual(normalize(await missing.text()));
      }
    });
    bind('the owner has requested a signed grant for {file}', async (w, _, file) => {
      const image = file === 'image';
      w.bytes = image ? png : text;
      const upload = await w.lab.store.addFileSource(principals.alpha, {
        spaceId, bytes: w.bytes, mimeType: image ? 'image/png' : 'text/plain',
        filename: image ? 'survey.png' : 'survey.txt', why,
      });
      const from = Date.now();
      w.grant = await w.lab.invoke('alpha', 'kb_get_source_file_ref', { sourceId: upload.source.id });
      w.grantRequested = { from, to: Date.now() };
    });
    bind('the recipient downloads the original with a single grant and {preference}', async (w, _, preference) => {
      const url = new URL(w.grant!.downloadUrl);
      if (preference === 'inline preference') url.searchParams.set('disposition', 'inline');
      w.response = await fetch(url, { headers: { 'X-Vellum-File-Token': w.grant!.fileToken } });
    });
    bind('the exact original bytes are returned as {disposition}', async (w, _, disposition) => {
      expect(w.response!.status).toBe(200);
      expect(Buffer.from(await w.response!.arrayBuffer())).toEqual(w.bytes);
      expect(w.response!.headers.get('content-disposition')).toMatch(new RegExp('^' + disposition + ';'));
      expect(w.response!.headers.get('x-frame-options')).toBe(disposition === 'inline' ? 'SAMEORIGIN' : 'DENY');
    });
    bind('the response prevents caching and MIME sniffing', w => {
      expect(w.response!.headers.get('cache-control')).toMatch(/no-store/);
      expect(w.response!.headers.get('x-content-type-options')).toBe('nosniff');
    });
    bind('the grant lasts five minutes', w => {
      const expiresAt = Date.parse(w.grant!.expiresAt);
      expect(expiresAt).toBeGreaterThanOrEqual(w.grantRequested.from + 5 * 60_000);
      expect(expiresAt).toBeLessThanOrEqual(w.grantRequested.to + 5 * 60_000);
    });
    bind('the recipient reuses the same grant just before it expires', async w => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(w.grant!.expiresAt) - 1);
      w.response = await fetch(w.grant!.downloadUrl, { headers: { 'X-Vellum-File-Token': w.grant!.fileToken } });
    });
    bind('the recipient reuses the same grant once its lifetime has ended', async w => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(w.grant!.expiresAt));
      w.response = await fetch(w.grant!.downloadUrl, { headers: { 'X-Vellum-File-Token': w.grant!.fileToken } });
    });
    bind('reads from the backing store are failing', async w => {
      // Fail every store operation, so a probe coupled to any of them is caught.
      const store = w.lab.store;
      const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(store))
        .filter(name => name !== 'constructor' && name !== 'close') as Array<'search'>;
      expect(methods).toEqual(expect.arrayContaining(['search', 'listSpaces', 'getSpace']));
      for (const method of methods) {
        w.storeCalls.push(vi.spyOn(store, method).mockRejectedValue(new Error('Backing store unavailable')));
      }
      expect((await w.lab.request('alpha', searchPath({ q: 'survey' }))).status).toBeGreaterThanOrEqual(400);
      for (const call of w.storeCalls) call.mockClear();
    });
    bind('an anonymous client checks the service health', async w => {
      w.response = await fetch(w.lab.url + '/health');
      for (const call of w.storeCalls) expect(call).not.toHaveBeenCalled();
    });
    bind('the recipient attempts a download with {problem}', async (w, _, problem) => {
      const url = new URL(w.grant!.downloadUrl);
      let token = w.grant!.fileToken;
      if (problem === 'a tampered grant') token = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
      if (problem === 'an expired grant') vi.spyOn(Date, 'now').mockReturnValue(Date.parse(w.grant!.expiresAt));
      if (problem === 'a different library') url.pathname = url.pathname.replace(base, '/api/spaces/' + otherSpace);
      if (problem === 'a different file') url.pathname = url.pathname.replace(/\/sources\/[^/]+\//, '/sources/other-file/');
      if (problem === 'two copies of the grant') url.searchParams.set('fileToken', token);
      w.response = await fetch(url, { headers: { 'X-Vellum-File-Token': token } });
    });
    bind('an anonymous client probes the service and opens the OAuth discovery documents', async w => {
      const server = await w.browserServer();
      w.response = await fetch(server.url + '/health');
      w.responses = await Promise.all(['oauth-protected-resource/mcp', 'oauth-authorization-server']
        .map(path => fetch(server.url + '/.well-known/' + path)));
    });
    bind('the service reports that it is running', async w => {
      expect(w.response!.status).toBe(200);
      expect(await w.response!.json()).toMatchObject({ ok: true, service: 'vellum' });
    });
    bind('the documents identify the protected MCP resource and authorization endpoints', async w => {
      const [resource, authorization] = w.responses;
      expect(resource!.status).toBe(200);
      expect(authorization!.status).toBe(200);
      expect(await resource!.json()).toMatchObject({ resource: origin + '/mcp', authorization_servers: [origin] });
      expect(await authorization!.json()).toMatchObject({ issuer: origin, authorization_endpoint: origin + '/oauth/authorize',
        token_endpoint: origin + '/oauth/token' });
    });
    bind('the owner has an authenticated browser session', async w => {
      await w.browserServer();
      const { cookie, csrf } = await issueSession(signer(origin, w.signingKey), identity, 'Owner');
      w.cookie = cookie.split(';')[0]!;
      w.csrf = csrf;
    });
    bind('the browser submits a source without CSRF proof', async w => {
      w.response = await browserWrite(w);
    });
    bind('the write is refused', w => expect(w.response!.status).toBe(403));
    bind('the browser submits the source with same-origin CSRF proof', async w => {
      w.response = await browserWrite(w, w.csrf);
    });
    bind('the source is accepted', async w => {
      expect(w.response!.status).toBe(201);
      expect(await w.response!.json()).toMatchObject({ source: { status: 'accepted' } });
    });
    bind('the browser requests a new space without valid CSRF proof', async w => {
      w.response = await browserSpace(w, 'invalid-proof');
    });
    bind('the browser requests a new space with same-origin CSRF proof', async w => {
      w.response = await browserSpace(w, w.csrf);
    });
    bind('the owner can see the new private space in the space list', async w => {
      expect(w.response!.status).toBe(201);
      const server = await w.browserServer();
      const response = await fetch(server.url + '/api/spaces', { headers: { cookie: w.cookie } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        spaces: expect.arrayContaining([expect.objectContaining({ name: 'Field notes', visibility: 'private' })]),
      });
    });
    bind('the browser repeats the space creation request', async w => {
      w.response = await browserSpace(w, w.csrf);
    });
    bind('the service reports that the space already exists', async w => {
      expect(w.response!.status).toBe(409);
      expect(await w.response!.json()).toMatchObject({ error: 'Space already exists' });
    });
    bind('the owner has a continuation for a search with more results', async w => {
      await seedSurvey(w.lab.store, principals.alpha, 'first');
      const result = await w.lab.invoke<{ nextCursor: string }>('alpha', 'kb_search', { query: 'survey', limit: 1 });
      expect(result.nextCursor).toBeTruthy();
      w.cursor = result.nextCursor;
    });
    bind('the owner uses a malformed continuation or reuses it under a different grant over {interface}', async (w, _, transport) => {
      w.expectedErrorStatus = transport === 'MCP' ? 200 : 400;
      w.responses = await Promise.all((['alpha', 'reader'] as const).map((actor, i) => {
        const cursor = i ? w.cursor : 'invalid!';
        return transport === 'MCP' ? w.lab.rpc(actor, 'kb_search', { query: 'survey', limit: 1, cursor })
          : w.lab.request(actor, searchPath({ q: 'survey', limit: '1', cursor }));
      }));
    });
    bind('both continuation requests fail cleanly', async w => {
      for (const response of w.responses) {
        expect(response.status).toBe(w.expectedErrorStatus);
        expect(await errors(response)).toMatch(/invalid .*cursor/i);
      }
    });
    return createWorld;
  });
