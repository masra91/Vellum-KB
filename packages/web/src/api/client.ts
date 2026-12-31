import type {
  AddFileSourceResult,
  AddSourceInput,
  AddSourceResult,
  AuditQueryFilter,
  AuditQueryResult,
  ClaimRecord,
  EntityPageResult,
  EntityRecord,
  GraphResponse,
  LinkRecord,
  McpConnectionRecord,
  UpdateConnectionGrantsInput,
  PrincipalContext,
  QueueStats,
  ResolveReviewInput,
  SourceApprovalBatchInput,
  SourceApprovalBatchResult,
  ResolveReviewResult,
  ReviewRecord,
  SearchResponse,
  SourceRecord,
  SpaceRecord,
  CreateSpaceInput,
  ViewerOverviewResponse,
  WorkItem,
  WorkItemStatus,
} from '@vellum/core';
import { errorMessage } from '../lib/errors';
import type {
  FederatedProviderStatus,
  SessionInfo,
  SyntheticStore,
  TokenSummaryDTO,
} from '../data/syntheticFallback';
import { fileMime, fileProblem, type UploadFileInput } from '../lib/sourceFiles';

class NonJsonResponse extends Error {}

/** No Vellum service answered. The viewer must say so rather than show other data. */
export class ServerUnreachableError extends Error {
  constructor(cause?: unknown) {
    super('Cannot reach the Vellum server. Check your connection, then try again.', { cause });
    this.name = 'ServerUnreachableError';
  }
}

// fetch rejects with a TypeError when the network fails; our own deadline is a TimeoutError.
function isNoAnswer(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError');
}

type ClientMode = 'live' | 'synthetic';

export class ApiHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
  }
}

export function getAuthLoginUrl(provider: FederatedProviderStatus['provider']): string {
  return `/auth/login/${encodeURIComponent(provider)}`;
}

export const ALL_FEDERATED_PROVIDERS: ReadonlyArray<Pick<FederatedProviderStatus, 'provider' | 'label' | 'primary'>> = [
  { provider: 'microsoft', label: 'Microsoft', primary: true },
  { provider: 'google', label: 'Google' },
  { provider: 'apple', label: 'Apple' },
];

function buildProviderStatuses(enabledProviders: readonly string[]): FederatedProviderStatus[] {
  const enabledSet = new Set(enabledProviders.map((p) => p.toLowerCase()));
  return ALL_FEDERATED_PROVIDERS.map((entry) => {
    const configured = enabledSet.has(entry.provider);
    return {
      provider: entry.provider,
      label: entry.label,
      configured,
      primary: entry.primary,
      statusNote: configured ? 'Enabled on server' : 'Not configured on server',
    };
  });
}

function isExplicitDemoQuery(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('demo') === '1';
  } catch {
    return false;
  }
}

function spaceUrl(spaceId: string, resource: string, params?: URLSearchParams): string {
  return `/api/spaces/${encodeURIComponent(spaceId)}/${resource}${params?.size ? `?${params}` : ''}`;
}

function sourceUrl(spaceId: string, sourceId: string): string {
  return spaceUrl(spaceId, `sources/${encodeURIComponent(sourceId)}`);
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

interface VellumApiClientOptions {
  syntheticStore?: SyntheticStore;
  fetchImpl?: typeof fetch;
  forceDemo?: boolean;
}

export class VellumApiClient {
  private mode: ClientMode = 'synthetic';
  private probed = false;
  private sessionGeneration = 0;
  private csrfToken: string | null = null;
  private cookieSession = false;
  private store?: SyntheticStore;
  private fetchImpl: typeof fetch;
  private forceDemo: boolean | undefined;
  private injectedStore: boolean;

  constructor(syntheticStoreOrOpts?: SyntheticStore | VellumApiClientOptions) {
    const opts = syntheticStoreOrOpts && 'listSpaces' in syntheticStoreOrOpts
      ? { syntheticStore: syntheticStoreOrOpts }
      : syntheticStoreOrOpts;
    this.store = opts?.syntheticStore;
    this.fetchImpl = opts?.fetchImpl ?? ((...args) => fetch(...args));
    this.forceDemo = opts?.forceDemo;
    this.injectedStore = Boolean(this.store);
  }

  private get synthetic(): SyntheticStore {
    if (!this.store) throw new Error('Initialize the viewer session before loading study data.');
    return this.store;
  }

  getMode(): ClientMode {
    return this.mode;
  }

  getCsrfToken(): string | null {
    return this.csrfToken;
  }

  private checkSession(generation: number, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (generation !== this.sessionGeneration) {
      throw new DOMException('Session changed', 'AbortError');
    }
  }

  private async ensureCsrfToken(signal?: AbortSignal, required = false): Promise<string | null> {
    if (this.mode !== 'live') return null;
    if (this.csrfToken) return this.csrfToken;
    const generation = this.sessionGeneration;
    try {
      const res = await this.fetchJson<{ csrfToken?: string }>('/auth/csrf', signal, 1500);
      this.checkSession(generation, signal);
      if (res?.csrfToken) {
        this.csrfToken = res.csrfToken;
        return this.csrfToken;
      }
    } catch (err) {
      if (required) throw err;
      // CSRF endpoint may be absent in local-dev synthetic server mode
    }
    if (required) throw new Error('Unable to verify this session. Sign in again and retry.');
    return null;
  }

  private async fetchJson<T>(
    url: string,
    externalSignal?: AbortSignal,
    timeoutMs = 5000,
    body?: object,
    requireCsrf = false,
    method: 'POST' | 'PATCH' = 'POST',
  ): Promise<T> {
    const generation = this.sessionGeneration;
    const init: RequestInit = { credentials: 'same-origin' };
    // Let fetch supply the multipart boundary for files.
    if (body !== undefined) {
      init.method = method;
      const multipart = body instanceof FormData;
      init.body = multipart ? body : JSON.stringify(body);
      const headers: Record<string, string> = {};
      if (!multipart) headers['Content-Type'] = 'application/json';
      const token = await this.ensureCsrfToken(externalSignal, (multipart || requireCsrf) && this.cookieSession);
      if (token) headers['X-CSRF-Token'] = token;
      init.headers = headers;
    }

    const { signal, cleanup } = combineSignals(timeoutMs, externalSignal);
    try {
      this.checkSession(generation, signal);
      init.signal = signal;
      const res = await this.fetchImpl(url, init);
      const contentType = res.headers.get('content-type') ?? '';
      const text = await res.text().catch((cause: unknown) => {
        this.checkSession(generation, signal);
        // Response headers already establish that this is a live server.
        if (!res.ok) return '';
        throw new Error('Unable to read the server response.', { cause });
      });
      this.checkSession(generation, signal);

      if (!res.ok) {
        let serverMessage = `HTTP ${res.status}`;
        if (contentType.includes('application/json') && text) {
          try {
            const parsed = JSON.parse(text) as { error?: string; message?: string };
            const detail = parsed.error || parsed.message;
            if (detail) serverMessage = `HTTP ${res.status}: ${detail}`;
          } catch {
            // keep default status message
          }
        }
        throw new ApiHttpError(res.status, serverMessage);
      }

      if (!contentType.includes('application/json')) {
        throw new NonJsonResponse('Unexpected response from the server.');
      }
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      cleanup();
    }
  }

  private async fetchEnabledProviders(signal?: AbortSignal): Promise<string[] | null> {
    try {
      const data = await this.fetchJson<{ enabledProviders?: string[]; providers?: Array<string | { provider: string; configured?: boolean }> }>(
        '/auth/providers', signal, 2000,
      );
      if (Array.isArray(data?.enabledProviders)) {
        return data.enabledProviders;
      }
      if (Array.isArray(data?.providers)) {
        return data.providers
          .map((p) => (typeof p === 'string' ? p : p.configured ? p.provider : ''))
          .filter(Boolean);
      }
    } catch {
      // Fall back to session.enabledProviders when /auth/providers is not served
    }
    return null;
  }

  async initSession(signal?: AbortSignal): Promise<SessionInfo> {
    signal?.throwIfAborted();
    const generation = ++this.sessionGeneration;
    this.csrfToken = null;
    this.cookieSession = false;
    // Sample data is opt-in only: ?demo=1, forceDemo, or a store handed in by a test.
    if (this.forceDemo ?? (this.injectedStore || isExplicitDemoQuery())) {
      this.probed = true;
      this.mode = 'synthetic';
    }

    if (!this.probed) {
      try {
        const health = await this.fetchJson<{ ok?: boolean }>('/health', signal, 1500);
        this.checkSession(generation, signal);
        if (health?.ok !== true) throw new Error('Unexpected health response from the server.');
        this.mode = 'live';
      } catch (err) {
        // A cancelled React mount must not affect the next mount.
        this.checkSession(generation, signal);
        // An HTTP status establishes that the server is reachable.
        if (err instanceof ApiHttpError) this.mode = 'live';
        else if (err instanceof NonJsonResponse || isNoAnswer(err)) throw new ServerUnreachableError(err);
        else throw err;
      }
      this.probed = true;
    }

    if (this.mode === 'synthetic') {
      if (!this.store) {
        const { createSyntheticStore } = await import('../data/syntheticFallback');
        this.checkSession(generation, signal);
        this.store ??= createSyntheticStore();
      }
      return this.synthetic.getSession();
    }

    const providersPromise = this.fetchEnabledProviders(signal);
    let data: {
      authenticated?: boolean;
      principal?: PrincipalContext;
      enabledProviders?: string[];
      providers?: FederatedProviderStatus[];
      tokens?: TokenSummaryDTO[];
    };
    try {
      data = await this.fetchJson('/api/auth/session', signal, 3000);
    } catch (err) {
      // Only a session 401 represents sign-out. Never substitute demo data for a live error.
      if (!(err instanceof ApiHttpError && err.status === 401)) {
        this.checkSession(generation, signal);
        throw isNoAnswer(err) ? new ServerUnreachableError(err) : err;
      }
      data = { authenticated: false };
    }

    const enabled = await providersPromise;
    this.checkSession(generation, signal);
    const providers = enabled !== null
      ? buildProviderStatuses(enabled)
      : data.providers ?? buildProviderStatuses(data.enabledProviders ?? []);
    const principal = data.authenticated === false || !data.principal ? null : data.principal;
    if (principal) {
      this.cookieSession = principal.authMethod !== 'api_token';
      void this.ensureCsrfToken(signal);
    } else {
      this.csrfToken = null;
    }
    return {
      authenticated: Boolean(principal),
      mode: 'live',
      allowlistMode: 'single-user-fail-closed',
      principal,
      providers,
      tokens: principal && Array.isArray(data.tokens) ? data.tokens : [],
    };
  }

  private post<T>(url: string, body: object, timeoutMs = 8000): Promise<T> {
    return this.fetchJson(url, undefined, timeoutMs, body);
  }

  async logout(): Promise<{ ok: boolean; mode: ClientMode; error?: string }> {
    if (this.mode === 'live') {
      try {
        await this.post('/auth/logout', {}, 3000);
      } catch (err) {
        // 401 means the session already expired. A 403 is ambiguous: the hosted
        // server answers it both for an expired session and for a rejected proof.
        const status = err instanceof ApiHttpError ? err.status : undefined;
        if (status !== 401 && !(status === 403 && await this.sessionHasEnded())) {
          return { ok: false, mode: 'live', error: errorMessage(err, 'Unable to sign out.') };
        }
      }
      this.sessionGeneration++;
      this.csrfToken = null;
      this.cookieSession = false;
      return { ok: true, mode: 'live' };
    }
    this.sessionGeneration++;
    this.store?.releaseOriginals();
    this.store = undefined;
    return { ok: true, mode: 'synthetic' };
  }

  /** True only when the server positively says there is no session. */
  private async sessionHasEnded(): Promise<boolean> {
    try {
      const data = await this.fetchJson<{ authenticated?: boolean }>('/api/auth/session', undefined, 3000);
      return data.authenticated === false;
    } catch (err) {
      return err instanceof ApiHttpError && err.status === 401;
    }
  }

  async listSpaces(signal?: AbortSignal): Promise<SpaceRecord[]> {
    if (this.mode === 'live') {
      const res = await this.fetchJson<{ spaces?: SpaceRecord[] } | SpaceRecord[]>('/api/spaces', signal);
      return Array.isArray(res) ? res : (res.spaces ?? []);
    }
    return this.synthetic.listSpaces();
  }

  async listConnections(signal?: AbortSignal): Promise<McpConnectionRecord[]> {
    if (this.mode === 'live') {
      const { connections } = await this.fetchJson<{ connections: McpConnectionRecord[] }>('/api/connections', signal);
      return connections;
    }
    return this.synthetic.listConnections();
  }

  async updateConnectionGrants(
    connectionId: string, input: Omit<UpdateConnectionGrantsInput, 'connectionId'>,
  ): Promise<McpConnectionRecord> {
    if (this.mode === 'live') {
      const path = `/api/connections/${encodeURIComponent(connectionId)}`;
      const { connection } = await this.fetchJson<{ connection: McpConnectionRecord }>(
        path, undefined, 8000, input, true, 'PATCH',
      );
      return connection;
    }
    return this.synthetic.updateConnectionGrants(connectionId, input);
  }

  async revokeConnection(connectionId: string, why?: string): Promise<McpConnectionRecord> {
    if (this.mode === 'live') {
      const path = `/api/connections/${encodeURIComponent(connectionId)}/revoke`;
      const { connection } = await this.fetchJson<{ connection: McpConnectionRecord }>(
        path, undefined, 8000, { why }, true,
      );
      return connection;
    }
    return this.synthetic.revokeConnection(connectionId, why);
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
    if (this.mode === 'live') {
      const { space } = await this.fetchJson<{ space: SpaceRecord }>('/api/spaces', undefined, 8000, input, true);
      return space;
    }
    return this.synthetic.createSpace(input);
  }

  async getOverview(spaceId: string, signal?: AbortSignal): Promise<ViewerOverviewResponse> {
    if (this.mode === 'live') return this.fetchJson(spaceUrl(spaceId, 'overview'), signal);
    return this.synthetic.getOverview(spaceId);
  }

  async getGraph(spaceId: string, signal?: AbortSignal): Promise<GraphResponse> {
    if (this.mode === 'live') return this.fetchJson(spaceUrl(spaceId, 'graph'), signal);
    return this.synthetic.getGraph(spaceId);
  }

  async search(
    spaceId: string,
    query: string,
    opts?: { kinds?: Array<'entity' | 'claim' | 'source'>; limit?: number; signal?: AbortSignal },
  ): Promise<SearchResponse> {
    if (this.mode === 'live') {
      const params = new URLSearchParams({ q: query });
      if (opts?.kinds?.length) params.set('kinds', opts.kinds.join(','));
      if (opts?.limit) params.set('limit', String(opts.limit));
      return this.fetchJson(spaceUrl(spaceId, 'search', params), opts?.signal);
    }
    return this.synthetic.search(spaceId, query, opts);
  }

  async listSources(
    spaceId: string,
    signal?: AbortSignal,
  ): Promise<{ sources: SourceRecord[] }> {
    if (this.mode === 'live') return this.fetchJson(spaceUrl(spaceId, 'sources'), signal);
    return this.synthetic.listSources(spaceId);
  }

  async getSource(
    spaceId: string,
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<{ source: SourceRecord; rawContent: string } | null> {
    if (this.mode === 'live') return this.fetchJson(sourceUrl(spaceId, sourceId), signal);
    return this.synthetic.getSource(spaceId, sourceId);
  }

  async addSource(input: AddSourceInput): Promise<AddSourceResult> {
    if (this.mode === 'live') {
      const { spaceId, ...body } = input;
      return this.post(spaceUrl(spaceId, 'sources'), body);
    }
    return this.synthetic.addSource(input);
  }

  async uploadFileSource(input: UploadFileInput): Promise<AddFileSourceResult> {
    if (this.mode === 'synthetic') {
      return this.synthetic.uploadFileSource(input);
    }
    const { spaceId, file, title, why, url, capturedAt, autoEnqueue = true } = input;
    const problem = fileProblem(file);
    if (problem) throw new Error(problem);
    const body = new FormData();
    const mime = fileMime(file);
    body.append('file', mime === file.type ? file : new File([file], file.name, { type: mime }));
    body.append('title', title?.trim() || file.name);
    body.append('why', why.trim());
    if (url) body.append('url', url);
    if (capturedAt) body.append('capturedAt', capturedAt);
    body.append('autoEnqueue', String(autoEnqueue));
    return this.post(spaceUrl(spaceId, 'files'), body, 120_000);
  }

  getSourceFileUrl(spaceId: string, sourceId: string, inline = false): string {
    if (this.mode === 'synthetic') return this.synthetic.getSourceFileUrl(spaceId, sourceId, inline);
    return `${sourceUrl(spaceId, sourceId)}/file${inline ? '?disposition=inline' : ''}`;
  }

  async listEntities(
    spaceId: string,
    signal?: AbortSignal,
  ): Promise<{ entities: EntityRecord[] }> {
    if (this.mode === 'live') return this.fetchJson(spaceUrl(spaceId, 'entities'), signal);
    return this.synthetic.listEntities(spaceId);
  }

  async getEntityPage(spaceId: string, entityId: string, signal?: AbortSignal, maxBytes?: number): Promise<EntityPageResult> {
    if (this.mode !== 'live') return this.synthetic.getEntityPage(spaceId, entityId, maxBytes);
    const params = new URLSearchParams();
    if (maxBytes !== undefined) params.set('maxBytes', String(maxBytes));
    return this.fetchJson(spaceUrl(spaceId, `entities/${encodeURIComponent(entityId)}/page`, params), signal);
  }

  async getEntity(
    spaceId: string,
    entityId: string,
    signal?: AbortSignal,
  ): Promise<{ entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] } | null> {
    if (this.mode === 'live') return this.fetchJson(spaceUrl(spaceId, `entities/${encodeURIComponent(entityId)}`), signal);
    return this.synthetic.getEntity(spaceId, entityId);
  }

  async listClaims(
    spaceId: string,
    opts?: { entityId?: string; reviewState?: ClaimRecord['reviewState']; signal?: AbortSignal },
  ): Promise<{ claims: ClaimRecord[] }> {
    if (this.mode === 'live') {
      const params = new URLSearchParams();
      if (opts?.entityId) params.set('entityId', opts.entityId);
      if (opts?.reviewState) params.set('reviewState', opts.reviewState);
      return this.fetchJson(spaceUrl(spaceId, 'claims', params), opts?.signal);
    }
    return this.synthetic.listClaims(spaceId, opts);
  }

  async listReviews(
    spaceId: string,
    status?: ReviewRecord['status'],
    signal?: AbortSignal,
  ): Promise<ReviewRecord[]> {
    if (this.mode === 'live') {
      const params = status ? new URLSearchParams({ status }) : undefined;
      return (await this.fetchJson<{ reviews: ReviewRecord[] }>(spaceUrl(spaceId, 'reviews', params), signal)).reviews;
    }
    return this.synthetic.listReviews(spaceId, status);
  }

  async resolveSourceApprovalBatch(spaceId: string, input: SourceApprovalBatchInput): Promise<SourceApprovalBatchResult> {
    if (this.mode === 'live') return this.post(spaceUrl(spaceId, 'reviews/batch-resolve'), input);
    return this.synthetic.resolveSourceApprovalBatch(spaceId, input);
  }

  async resolveReview(
    spaceId: string,
    reviewId: string,
    payload: Omit<ResolveReviewInput, 'spaceId' | 'reviewId'>,
  ): Promise<ResolveReviewResult> {
    if (this.mode === 'live') {
      return this.post(spaceUrl(spaceId, `reviews/${encodeURIComponent(reviewId)}/resolve`), payload);
    }
    return this.synthetic.resolveReview(spaceId, reviewId, payload);
  }

  async getQueue(
    spaceId: string,
    status?: WorkItemStatus,
    signal?: AbortSignal,
  ): Promise<{ stats: QueueStats; items: WorkItem[] }> {
    if (this.mode === 'live') {
      const params = status ? new URLSearchParams({ status }) : undefined;
      return this.fetchJson(spaceUrl(spaceId, 'queue', params), signal);
    }
    return this.synthetic.getQueue(spaceId, status);
  }

  async requeueWorkItem(
    spaceId: string,
    workItemId: string,
    why: string,
  ): Promise<{ workItem: WorkItem; auditEntryId: string }> {
    if (this.mode === 'live') {
      return this.post(spaceUrl(spaceId, `queue/${encodeURIComponent(workItemId)}/requeue`), { why });
    }
    return this.synthetic.requeueWorkItem(spaceId, workItemId, why);
  }

  async queryAudit(filter: AuditQueryFilter, signal?: AbortSignal): Promise<AuditQueryResult> {
    if (this.mode === 'live') {
      const params = new URLSearchParams();
      if (filter.action) params.set('action', filter.action);
      if (filter.principalId) params.set('principalId', filter.principalId);
      if (filter.connectionId) params.set('connectionId', filter.connectionId);
      if (filter.text?.trim()) params.set('text', filter.text.trim());
      if (filter.subjectId?.trim()) params.set('subjectId', filter.subjectId.trim());
      if (filter.since) params.set('since', filter.since);
      if (filter.until) params.set('until', filter.until);
      if (filter.limit) params.set('limit', String(filter.limit));
      if (filter.cursor) params.set('cursor', filter.cursor);
      return this.fetchJson(spaceUrl(filter.spaceId, 'audit', params), signal);
    }
    return this.synthetic.queryAudit(filter);
  }
}

export const vellumClient = new VellumApiClient();
