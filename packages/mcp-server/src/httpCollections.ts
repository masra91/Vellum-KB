import {
  sanitizeAuditEntry, type ClaimRecord, type ConnectionScope, type PrincipalContext, type SpaceStore,
} from '@vellum/core';
import {
  AuditActionSchema, ChangeKindSchema, ReviewStatusSchema, SearchKindSchema, WorkItemStatusSchema,
} from './validation.js';
import { listChanges, queryAudit, queueStatus } from './responses.js';
import {
  HttpError, timestampParam, intParam, enumParam, kindsParam, pageOptions, dateRange,
} from './httpShared.js';

const SEARCH_PARAMS = new Set(['q', 'kinds', 'currentOnly', 'sortBy', 'limit', 'cursor', 'since', 'until']);
const CLAIM_REVIEW_STATES = ['unreviewed', 'reviewed', 'disputed', 'superseded'] satisfies ClaimRecord['reviewState'][];

function search(store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) {
  const q = params.get('q')?.trim();
  if (!q) throw new HttpError(400, "Query parameter 'q' is required");
  for (const key of params.keys()) {
    if (!SEARCH_PARAMS.has(key)) throw new HttpError(400, 'Invalid search parameter: ' + key);
  }
  const kinds = kindsParam(params, SearchKindSchema.options, 'search');
  const current = params.get('currentOnly');
  if (current !== null && current !== 'true' && current !== 'false') throw new HttpError(400, 'Invalid currentOnly');
  const sortBy = params.get('sortBy') ?? 'relevance';
  if (sortBy !== 'recency' && sortBy !== 'relevance') throw new HttpError(400, 'Invalid sortBy');
  return store.search(principal, spaceId, q, {
    kinds,
    ...pageOptions(params), currentOnly: current === 'true', sortBy, ...dateRange(params),
  });
}

function changes(store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) {
  const since = timestampParam(params, 'since');
  const after = params.get('afterSequence');
  if (after !== null && !/^\d+$/.test(after)) throw new HttpError(400, 'Invalid afterSequence');
  const includeDetails = params.get('includeDetails');
  if (includeDetails !== null && includeDetails !== 'true' && includeDetails !== 'false') {
    throw new HttpError(400, 'Invalid includeDetails');
  }
  return listChanges(store, principal, spaceId, since, {
    afterSequence: intParam(params, 'afterSequence', Number.MAX_SAFE_INTEGER, 0),
    kinds: kindsParam(params, ChangeKindSchema.options, 'change'),
    ...(includeDetails !== null && { includeDetails: includeDetails === 'true' }),
    ...pageOptions(params), why: params.get('why')?.trim(),
  });
}

interface ReadRoute {
  action: string;
  allow?: string | null;
  scopes: readonly ConnectionScope[];
  run: (store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) => Promise<unknown>;
}

// Exact collection names only. Item paths and mutations are matched separately below.
export const readRoutes = new Map<string, ReadRoute>([
  ['overview', {
    action: 'overview', scopes: ['read'],
    async run(store, principal, spaceId) {
      const overview = await store.getOverview(principal, spaceId);
      return { ...overview, recentAudit: overview.recentAudit.map(sanitizeAuditEntry) };
    },
  }],
  ['search', { action: 'search', scopes: ['read'], run: search }],
  ['changes', { action: 'changes', allow: null, scopes: ['read'], run: changes }],
  ['evidence', {
    action: 'evidence', allow: null, scopes: ['read'],
    run(store, principal, spaceId, params) {
      const q = params.get('q')?.trim();
      if (!q) throw new HttpError(400, 'q is required');
      return store.evidence(principal, spaceId, q, {
        limit: intParam(params, 'limit', 100), why: params.get('why')?.trim(),
      });
    },
  }],
  ['graph', {
    action: 'graph', scopes: ['read'],
    run: (store, principal, spaceId) => store.getGraph(principal, spaceId),
  }],
  ['sources', {
    action: 'list_sources', allow: 'GET, POST', scopes: ['read'],
    run: (store, principal, spaceId) => store.listSources(principal, spaceId),
  }],
  ['entities', {
    action: 'list_entities', scopes: ['read'],
    run: (store, principal, spaceId) => store.listEntities(principal, spaceId),
  }],
  ['claims', {
    action: 'list_claims', scopes: ['read'],
    run: (store, principal, spaceId, params) => store.listClaims(principal, spaceId, {
      entityId: params.get('entityId') || undefined,
      reviewState: enumParam(params.get('reviewState'), CLAIM_REVIEW_STATES, 'reviewState'),
    }),
  }],
  ['reviews', {
    action: 'list_reviews', scopes: ['read'],
    async run(store, principal, spaceId, params) {
      const status = enumParam(params.get('status'), ReviewStatusSchema.options, 'review status');
      return { reviews: await store.listReviews(principal, spaceId, status) };
    },
  }],
  ['queue', {
    action: 'queue_status', scopes: ['queue_read', 'queue_work'],
    run(store, principal, spaceId, params) {
      const status = enumParam(params.get('status'), WorkItemStatusSchema.options, 'work item status');
      return queueStatus(store, principal, spaceId, status);
    },
  }],
  ['audit', {
    action: 'audit_query', scopes: ['audit_read'],
    run: (store, principal, spaceId, params) => queryAudit(store, principal, {
      spaceId,
      action: enumParam(params.get('action'), AuditActionSchema.options, 'audit action'),
      hideReads: enumParam(params.get('hideReads'), ['true', 'false'], 'hideReads') === 'true',
      limit: intParam(params, 'limit', 500),
      ...dateRange(params),
      principalId: params.get('principalId') || undefined,
      connectionId: params.get('connectionId') || undefined,
      subjectId: params.get('subjectId') || undefined,
      text: params.get('text') || undefined,
      cursor: params.get('cursor') || undefined,
    }),
  }],
]);
