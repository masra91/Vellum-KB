import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  canCreateSpace, MAX_SOURCE_APPROVALS, PAGE_MIN_BYTES, PAGE_MAX_BYTES, type ConnectionScope,
  type
  PrincipalContext,
} from '@vellum/core';
import { z } from 'zod';
import {
  CreateSpaceBodySchema, NonBlankWhySchema, RevokeConnectionBodySchema, UpdateConnectionBodySchema,
  isIsoTimestamp, passageQuerySchema, reviewFields, sourceFields,
} from './validation.js';
import { enforceConnectionManager, isSpaceAllowed } from './authTypes.js';
import { withSafeWorkItem } from './responses.js';
import {
  type HandlerOptions, requestMethod, HttpError, sendJson, sendCreated, assertJsonContentType,
  validateSameOriginIfPresent, safeDecodeSegment, intParam, authenticateRequest, requireRestAccess,
  requireBrowserProof, requireMethod, readPayload,
} from './httpShared.js';
import { readRoutes } from './httpCollections.js';

// Keep the REST default refinement message for invalid timestamps.
const RestAddSourceBodySchema = z.object({
  ...sourceFields, effectiveAt: z.string().trim().refine(isIsoTimestamp).optional(),
}).strict();
const RestSourceBatchSchema = z.object({
  reviewIds: z.array(z.string().max(180)).min(1).max(MAX_SOURCE_APPROVALS),
  optionId: z.enum(['approve', 'reject']),
  note: z.string().max(2048).optional(),
  why: NonBlankWhySchema.max(2048),
}).strict();
const RestResolveReviewBodySchema = z.object(reviewFields).strict();
const generationIdSchema = z.string().trim().min(1).max(128);
const startGenerationSchema = z.object({
  why: NonBlankWhySchema.max(2048), enqueue: z.boolean().optional(),
  model: z.string().trim().min(1).max(200).optional(), notes: z.string().max(2048).optional(),
}).strict();
const switchGenerationSchema = z.object({
  generationId: generationIdSchema, why: NonBlankWhySchema.max(2048),
}).strict();
const RestQueueReasonSchema = z.object({ why: NonBlankWhySchema }).strict();
async function handleConnections(
  req: IncomingMessage, res: ServerResponse, [rawId, action, ...rest]: string[], principal: PrincipalContext,
  { store, maxBodyBytes }: HandlerOptions,
) {
  const method = requestMethod(req);
  const label = action === 'revoke' ? 'revoke' : method === 'GET' ? 'list' : 'update';
  if (!await enforceConnectionManager(store, principal, `api:connections_${label}`))
    throw new HttpError(403, 'Managing connections requires tenant-wide admin access');
  if (!store.listConnections || !store.updateConnectionGrants || !store.revokeConnection)
    throw new HttpError(501, 'Connections not supported by this store');

  if (rawId === undefined) {
    requireMethod(method, 'GET');
    return sendJson(res, 200, { connections: await store.listConnections(principal) });
  }
  if (rest.length || (action !== undefined && action !== 'revoke')) throw new HttpError(404, 'Not found');
  requireMethod(method, action ? 'POST' : 'PATCH');
  requireBrowserProof(req);
  const connectionId = safeDecodeSegment(rawId);
  if (!action) {
    assertJsonContentType(req);
    const input = await readPayload(req, maxBodyBytes, UpdateConnectionBodySchema, 'connection');
    return sendJson(res, 200, { connection: await store.updateConnectionGrants(principal, { ...input, connectionId }) });
  }
  // The reason is optional, and so is the whole body.
  let why: string | undefined;
  if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0) {
    assertJsonContentType(req);
    ({ why } = await readPayload(req, maxBodyBytes, RevokeConnectionBodySchema, 'revocation'));
  }
  return sendJson(res, 200, {
    connection: await store.revokeConnection(principal, connectionId, why ?? 'Revoke connection'),
  });
}

export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: HandlerOptions,
): Promise<void> {
  const principal = await authenticateRequest(req, res, options);
  if (!principal) return;

  const method = requestMethod(req);
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    validateSameOriginIfPresent(req, options.publicOrigin);
  }
  const { pathname } = url;
  const { store, auth, maxBodyBytes } = options;
  if (pathname === '/api/auth/session') {
    requireMethod(method, 'GET');
    return sendJson(res, 200, {
      authenticated: true, principal, enabledProviders: auth.getEnabledProviders(), allowedSpaces: principal.allowedSpaces,
    });
  }
  if (pathname === '/api/spaces') {
    if (method === 'POST') {
      if (!canCreateSpace(principal)) throw new HttpError(403, 'Space creation requires tenant-wide admin access');
      requireBrowserProof(req);
      assertJsonContentType(req);
      const input = await readPayload(req, maxBodyBytes, CreateSpaceBodySchema, 'space');
      return sendJson(res, 201, { space: await store.createSpace(principal, input) });
    }
    requireMethod(method, 'GET', 'GET, POST');
    await requireRestAccess(store, principal, 'list_spaces', ['read']);
    const spaces = (await store.listSpaces(principal)).filter(space => isSpaceAllowed(principal, space.spaceId));
    return sendJson(res, 200, { spaces });
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments[1] === 'connections') return handleConnections(req, res, segments.slice(2), principal, options);
  if (segments.length < 4 || segments[0] !== 'api' || segments[1] !== 'spaces') {
    throw new HttpError(404, 'Not found');
  }
  const spaceId = safeDecodeSegment(segments[2]!);
  const resource = segments[3]!;
  const id = segments[4] !== undefined ? safeDecodeSegment(segments[4]) : undefined;
  const action = segments[5];

  const access = (action: string, ...scopes: ConnectionScope[]) =>
    requireRestAccess(store, principal, action, scopes, spaceId);
  async function mutation<T>(action: string, scopes: ConnectionScope[], schema: z.ZodType<T>, label: string) {
    assertJsonContentType(req);
    await access(action, ...scopes);
    return readPayload(req, maxBodyBytes, schema, label);
  }

  if (resource === 'generations' && segments.length <= 5) {
    await access('generations', 'queue_admin', 'review_decide', 'admin');
    if (id === 'compare') {
      requireMethod(method, 'GET');
      const params = z.object({ baselineId: generationIdSchema.optional(), candidateId: generationIdSchema })
        .strict().safeParse(Object.fromEntries(url.searchParams));
      if (!params.success) throw new HttpError(400, 'Invalid generation comparison');
      return sendJson(res, 200, await store.compareGenerations(principal, { spaceId, ...params.data }));
    }
    if (id !== undefined && id !== 'switch') throw new HttpError(404, 'Not found');
    if (!id && method === 'GET') return sendJson(res, 200, await store.listGenerations(principal, spaceId));
    requireMethod(method, 'POST', id ? 'POST' : 'GET, POST');
    requireBrowserProof(req);
    assertJsonContentType(req);
    if (id === 'switch') {
      const input = await readPayload(req, maxBodyBytes, switchGenerationSchema, 'generation switch');
      return sendJson(res, 200, await store.switchGeneration(principal, { ...input, spaceId }));
    }
    const input = await readPayload(req, maxBodyBytes, startGenerationSchema, 'generation');
    return sendJson(res, 201, await store.startRebuildGeneration(principal, { ...input, spaceId }));
  }

  if (segments.length === 4 && resource === 'sources' && method === 'POST') {
    const input = await mutation('add_source', ['add_source'], RestAddSourceBodySchema, 'source');
    return sendCreated(res, await store.addSource(principal, { ...input, spaceId }));
  }
  if (segments.length === 4) {
    const route = readRoutes.get(resource);
    if (!route) throw new HttpError(404, 'Not found');
    requireMethod(method, 'GET', route.allow);
    await access(route.action, ...route.scopes);
    return sendJson(res, 200, await route.run(store, principal, spaceId, url.searchParams));
  }

  if (segments.length === 5 && id && (resource === 'sources' || resource === 'entities')) {
    requireMethod(method, 'GET');
    const source = resource === 'sources';
    await access(source ? 'get_source' : 'get_entity', source ? 'read_sources' : 'read');
    const result = source
      ? await store.getSource(principal, spaceId, id)
      : await store.getEntity(principal, spaceId, id);
    if (!result) throw new HttpError(404, source ? 'Source not found' : 'Entity not found');
    return sendJson(res, 200, result);
  }

  if (segments.length === 5 && resource === 'reviews' && id === 'batch-resolve') {
    requireMethod(method, 'POST');
    requireBrowserProof(req);
    const input = await mutation('resolve_source_batch', ['review_decide'], RestSourceBatchSchema, 'source approval batch');
    return sendJson(res, 200, await store.resolveSourceApprovalBatch(principal, spaceId, input));
  }

  if (segments.length !== 6 || !id) throw new HttpError(404, 'Not found');
  if (resource === 'entities' && action === 'page') {
    requireMethod(method, 'GET');
    await access('entity_page', 'read');
    const params = url.searchParams;
    if (!id.trim() || params.size > 1 || (params.size && !/^\d+$/.test(params.get('maxBytes') ?? '')))
      throw new HttpError(400, 'Invalid entity page parameters');
    const maxBytes = intParam(params, 'maxBytes', PAGE_MAX_BYTES, PAGE_MIN_BYTES);
    return sendJson(res, 200, await store.getEntityPage(principal, spaceId, { entityId: id, maxBytes }));
  }
  if (resource === 'sources' && action === 'passage') {
    requireMethod(method, 'GET', null);
    await access('passage', 'read_sources');
    const params = url.searchParams;
    const why = params.get('why')?.trim();
    if (!why) throw new HttpError(400, 'A reason (why) is required');
    const query = passageQuerySchema.safeParse(params.get('query') ?? params.get('q') ?? undefined);
    if (!query.success) throw new HttpError(400, 'Invalid passage query');
    const result = await store.getSourcePassage(principal, spaceId, id, {
      query: query.data, quote: params.get('quote') ?? undefined,
      startOffset: intParam(params, 'startOffset', Number.MAX_SAFE_INTEGER, 0),
      maxChars: intParam(params, 'maxChars', 20_000),
    }, why);
    if (!result) throw new HttpError(404, 'Source not found');
    return sendJson(res, 200, result);
  }

  if (resource === 'work' && action === 'undo') {
    requireMethod(method, 'POST');
    requireBrowserProof(req);
    const { why } = await mutation('queue_undo_commit', ['queue_admin', 'admin'], RestQueueReasonSchema, 'commit undo');
    const result = await store.undoWorkCommit(principal, spaceId, { workItemId: id, why });
    return sendJson(res, result.undone ? 200 : 409, result);
  }
  const resolve = resource === 'reviews' && action === 'resolve';
  if (!resolve && !(resource === 'queue' && action === 'requeue')) throw new HttpError(404, 'Not found');
  requireMethod(method, 'POST');
  if (resolve) {
    // The Viewer uses this owner-scoped route for both answers and dismissals,
    // including questions currently claimed by a companion.
    const input = await mutation('resolve_review', ['review_decide'], RestResolveReviewBodySchema, 'review resolution');
    return sendJson(res, 200, await store.resolveReview(principal, { spaceId, reviewId: id, ...input }));
  }
  const { why } = await mutation('queue_requeue', ['queue_admin'], RestQueueReasonSchema, 'requeue');
  return sendJson(res, 200, withSafeWorkItem(await store.requeueDeadLetter(principal, spaceId, id, why)));
}
