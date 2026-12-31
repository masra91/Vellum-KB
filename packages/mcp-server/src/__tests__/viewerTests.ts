import type { PrincipalContext } from '@vellum/core';
import { describe, expect, it, vi } from 'vitest';
import { startVellumServer } from '../index.js';
import { StubSpaceStore } from './stubStore.js';
import {
  TENANT_ID, SPACE_MAIN, SPACE_PRIVATE, PINNED_ADMIN_TOKEN, OWNER_TOKEN, READER_TOKEN, ownerPrincipal,
  readerPrincipal, store, server, spacePath, sources, authHeaders, get, main, post,
} from './liveServerFixture.js';

export function viewerTests() {
  describe('Human Viewer REST API (/api/*)', () => {
    it('serves /api/auth/session and /api/spaces honoring allowedSpaces', async () => {
      const sessionRes = await get('/api/auth/session');
      expect(sessionRes.status).toBe(200);
      const session = (await sessionRes.json()) as {
        authenticated: boolean;
        principal: PrincipalContext;
        enabledProviders: string[];
        allowedSpaces: string[];
      };
      expect(session.authenticated).toBe(true);
      expect(session.principal.principalId).toBe(ownerPrincipal.principalId);
      expect(session.enabledProviders).toEqual(['microsoft', 'google']);
      expect(session.allowedSpaces).toEqual(['*']);

      const ownerSpacesRes = await get('/api/spaces');
      expect(ownerSpacesRes.status).toBe(200);
      const ownerSpaces = (await ownerSpacesRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(ownerSpaces.spaces.map((s) => s.spaceId).sort()).toEqual([SPACE_MAIN, SPACE_PRIVATE]);

      const readerSpacesRes = await get('/api/spaces', READER_TOKEN);
      expect(readerSpacesRes.status).toBe(200);
      const readerSpaces = (await readerSpacesRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(readerSpaces.spaces.map((s) => s.spaceId)).toEqual([SPACE_MAIN]);
    });

    it('creates a space once for tenant-wide admins and validates JSON strictly', async () => {
      const endpoint = '/api/spaces';
      for (const token of [READER_TOKEN, PINNED_ADMIN_TOKEN]) {
        expect((await post(endpoint, { name: 'New library' }, {}, token)).status).toBe(403);
      }
      for (const bad of [{ name: ' ' }, { name: 'Library', spaceId: 'BAD' }, { name: 'Library', ownerId: 'other' }]) {
        expect((await post(endpoint, bad)).status).toBe(400);
      }
      expect((await post(endpoint, { name: 'Library' }, { 'Content-Type': 'text/plain' })).status).toBe(415);
      const created = await post(endpoint, { name: '  New library  ' });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        space: { spaceId: 'new-library', name: 'New library', ownerId: ownerPrincipal.principalId, visibility: 'private' },
      });
      const duplicate = await post(endpoint, { name: 'Different name', spaceId: 'new-library' });
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ error: 'Space already exists' });
      const list = await get(endpoint);
      expect(await list.json()).toMatchObject({ spaces: expect.arrayContaining([expect.objectContaining({ spaceId: 'new-library', name: 'New library' })]) });
    });

    it('requires same-origin browser proof for both generation mutations', async () => {
      const browserStore = new StubSpaceStore([]);
      await browserStore.upsertSpace((await store.getSpace(TENANT_ID, SPACE_MAIN))!);
      const browser = await startVellumServer({
        store: browserStore,
        auth: {
          getEnabledProviders: () => ['microsoft'],
          resolveRequest: async () => ({ ok: true, principal: { ...ownerPrincipal, authMethod: 'microsoft' } }),
        },
      });
      try {
        const write = (path: string, body: object, proof: Record<string, string>) =>
          fetch(browser.url + spacePath + '/generations' + path, {
            method: 'POST', headers: { Cookie: 'session=fixture', 'Content-Type': 'application/json', ...proof },
            body: JSON.stringify({ ...body, why: 'Verify alternate graph' }),
          });
        const origin = { Origin: browser.url }, csrf = { 'X-CSRF-Token': 'fixture-proof' };
        for (const proof of [origin, csrf, { ...csrf, Origin: 'https://elsewhere.example' }]) {
          expect((await write('', {}, proof)).status).toBe(403);
          expect((await write('/switch', { generationId: 'gen_0' }, proof)).status).toBe(403);
        }
        const response = await write('', { enqueue: false }, { ...origin, ...csrf });
        expect(response.status).toBe(201);
        const created = await response.json() as { generation: { id: string } };
        expect((await write('/switch', { generationId: created.generation.id }, { ...origin, ...csrf })).status).toBe(200);
      } finally {
        await browser.close();
        browserStore.close();
      }
    });

    it('requires an Origin and CSRF header on cookie-authenticated space creation', async () => {
      const browserStore = new StubSpaceStore([]);
      const browser = await startVellumServer({
        store: browserStore,
        auth: {
          getEnabledProviders: () => ['microsoft'],
          resolveRequest: async () => ({ ok: true, principal: { ...ownerPrincipal, authMethod: 'microsoft' } }),
        },
      });
      try {
        const proofs: Record<string, string>[] = [
          { Origin: browser.url },
          { 'X-CSRF-Token': 'fixture-proof' },
          { Origin: 'https://elsewhere.example', 'X-CSRF-Token': 'fixture-proof' },
        ];
        for (const proof of proofs) {
          const response = await fetch(browser.url + '/api/spaces', {
            method: 'POST',
            headers: { Cookie: 'session=fixture', 'Content-Type': 'application/json', ...proof },
            body: JSON.stringify({ name: 'New library' }),
          });
          expect(response.status).toBe(403);
        }
        expect(await browserStore.getSpace(TENANT_ID, 'new-library')).toBeNull();
      } finally {
        await browser.close();
        browserStore.close();
      }
    });

    it('serves overview, search, graph, sources, entities, claims, reviews, queue, and audit routes', async () => {
      const overviewRes = await main('/overview');
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as { space: { spaceId: string }; counts: { entities: number } };
      expect(overview.space.spaceId).toBe(SPACE_MAIN);
      expect(overview.counts.entities).toBeGreaterThanOrEqual(2);

      const searchRes = await main('/search?q=Vellum&kinds=entity,claim&limit=5');
      expect(searchRes.status).toBe(200);
      const search = (await searchRes.json()) as { hits: unknown[] };
      expect(search.hits.length).toBeGreaterThanOrEqual(1);

      const graphRes = await main('/graph');
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as { nodes: unknown[]; edges: unknown[] };
      expect(graph.nodes.length).toBeGreaterThanOrEqual(2);
      expect(graph.edges.length).toBeGreaterThanOrEqual(1);

      const sourcesRes = await main('/sources');
      expect(sourcesRes.status).toBe(200);
      const sourcesList = (await sourcesRes.json()) as { sources: Array<{ id: string }> };
      expect(sourcesList.sources.some((s) => s.id === 'src_seed_1')).toBe(true);

      const createSrcRes = await post(sources, {
        title: 'REST Added Source', content: 'Uploaded through the Human Viewer REST endpoint.', why: 'human upload',
      });
      expect(createSrcRes.status).toBe(201);
      const createdSrc = (await createSrcRes.json()) as { source: { id: string } };

      const getSrcRes = await main(`/sources/${createdSrc.source.id}`);
      expect(getSrcRes.status).toBe(200);
      const fetchedSrc = (await getSrcRes.json()) as { rawContent: string };
      expect(fetchedSrc.rawContent).toContain('Human Viewer REST endpoint');

      // Reader without read_sources cannot read raw source content via REST either
      const readerRawSrc = await main(`/sources/${createdSrc.source.id}`, READER_TOKEN);
      expect(readerRawSrc.status).toBe(403);

      const entitiesRes = await main('/entities');
      expect(entitiesRes.status).toBe(200);
      const entities = (await entitiesRes.json()) as { entities: Array<{ id: string }> };
      expect(entities.entities.some((e) => e.id === 'ent_vellum')).toBe(true);

      const entityRes = await main('/entities/ent_vellum');
      expect(entityRes.status).toBe(200);
      const entity = (await entityRes.json()) as { entity: { id: string } };
      expect(entity.entity.id).toBe('ent_vellum');

      const claimsRes = await main('/claims?entityId=ent_vellum&reviewState=reviewed');
      expect(claimsRes.status).toBe(200);
      const claims = (await claimsRes.json()) as { claims: Array<{ id: string }> };
      expect(claims.claims.some((c) => c.id === 'clm_zero_llm')).toBe(true);

      const reviewsRes = await main('/reviews?status=open');
      expect(reviewsRes.status).toBe(200);
      const reviews = (await reviewsRes.json()) as { reviews: Array<{ id: string }> };
      expect(reviews.reviews.some((r) => r.id === 'rev_seed_1')).toBe(true);

      const resolveRes = await post(spacePath + '/reviews/rev_seed_1/resolve', {
        optionId: 'merge', why: 'owner confirmed merge in viewer',
      });
      expect(resolveRes.status).toBe(200);
      const resolved = (await resolveRes.json()) as { review: { status: string } };
      expect(resolved.review.status).toBe('resolved');

      // Enqueue, claim, fail to dead_letter, then requeue via REST
      const dlqEnq = await store.enqueueWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        type: 'custom',
        inputRefs: [],
        maxAttempts: 1,
        payload: { step: 'rest-requeue' },
        why: 'test rest requeue',
      });
      const dlqClaim = await store.claimWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        capabilities: ['custom'],
      });
      await store.failWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        workItemId: dlqEnq.workItem.id,
        leaseToken: dlqClaim!.workItem.leaseToken!,
        error: 'forced failure',
        retryable: false,
      });

      const queueRes = await main('/queue?status=dead_letter');
      expect(queueRes.status).toBe(200);
      const queueBody = (await queueRes.json()) as { stats: { deadLetter: number }; items: Array<{ id: string }> };
      expect(queueBody.stats.deadLetter).toBeGreaterThanOrEqual(1);
      expect(queueBody.items.some((i) => i.id === dlqEnq.workItem.id)).toBe(true);

      const requeueRes = await post(spacePath + `/queue/${dlqEnq.workItem.id}/requeue`, { why: 'requeued via human viewer' });
      expect(requeueRes.status).toBe(200);
      const requeued = (await requeueRes.json()) as { workItem: { status: string } };
      expect(requeued.workItem.status).toBe('queued');

      const auditRes = await main('/audit?action=auth.denied&limit=20');
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { entries: Array<{ action: string }>; totalMatched: number };
      expect(auditBody.totalMatched).toBeGreaterThanOrEqual(1);
      expect(auditBody.entries.every((e) => e.action === 'auth.denied')).toBe(true);
    });

    it('returns 403 for disallowed space on REST routes and logs auth.denied', async () => {
      const res = await get(`/api/spaces/${SPACE_PRIVATE}/overview`, READER_TOKEN);
      expect(res.status).toBe(403);
      const denied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_PRIVATE && e.connectionId === readerPrincipal.connectionId);
      expect(denied.length).toBeGreaterThanOrEqual(1);
    });

    it('returns clean 400, 404, 405, and 409 status codes on invalid REST requests', async () => {
      // 400 missing q
      const missingQ = await main('/search');
      expect(missingQ.status).toBe(400);

      // 400 invalid audit action
      const badAction = await main('/audit?action=nope');
      expect(badAction.status).toBe(400);

      // 404 missing entity & source & space
      const noEntity = await main('/entities/ent_missing');
      expect(noEntity.status).toBe(404);

      const noSource = await main('/sources/src_missing');
      expect(noSource.status).toBe(404);

      const noSpace = await get('/api/spaces/space_nonexistent/overview');
      expect(noSpace.status).toBe(404);

      // 405 wrong method
      const wrongMethod = await fetch(`${server.url}/api/spaces`, {
        method: 'DELETE',
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(wrongMethod.status).toBe(405);

      // 409 resolving an already-resolved review
      const conflictRes = await post(spacePath + '/reviews/rev_seed_1/resolve', {
        optionId: 'merge', why: 'duplicate resolve',
      });
      expect(conflictRes.status).toBe(409);

      const busy = vi.spyOn(store, 'search').mockRejectedValueOnce(
        Object.assign(new Error('Rate limit exceeded'), { statusCode: 429 }),
      );
      try {
        const response = await main('/search?q=Vellum');
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error: 'Rate limit exceeded' });
      } finally {
        busy.mockRestore();
      }
    });
  });
}
