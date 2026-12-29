import type {
  AddFileSourceResult,
  AddSourceInput,
  AddSourceResult,
  AuditQueryFilter,
  AuditQueryResult,
  ClaimRecord,
  EntityRecord,
  GraphResponse,
  LinkRecord,
  PrincipalContext,
  QueueStats,
  ReviewRecord,
  SearchResponse,
  SourceRecord,
  SpaceRecord,
  ViewerOverviewResponse,
  WorkItem,
  WorkItemStatus,
} from '@vellum/core';
import type {
  FederatedProviderStatus,
  SessionInfo,
  SyntheticStore,
  TokenSummaryDTO,
} from '../data/syntheticFallback';
import { fileMime, fileProblem, type UploadFileInput } from '../lib/sourceFiles';

class StaticPreviewResponse extends Error {}

export type ClientMode = 'live' | 'synthetic';

export class ApiHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
  }
}

export function getAuthLoginUrl(provider: 'microsoft' | 'google' | 'apple'): string {
  return `/auth/login/${encodeURIComponent(provider)}`;
}

const ALL_FEDERATED_PROVIDERS: ReadonlyArray<{
  provider: 'microsoft' | 'google' | 'apple';
  label: string;
  primary?: boolean;
}> = [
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

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export interface VellumApiClientOptions {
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
  private standalonePreview: boolean;
  private store?: SyntheticStore;
  private fetchImpl: typeof fetch;
  private forceDemo: boolean | undefined;

  constructor(syntheticStoreOrOpts?: SyntheticStore | VellumApiClientOptions) {
    if (syntheticStoreOrOpts && 'listSpaces' in syntheticStoreOrOpts) {
      this.store = syntheticStoreOrOpts;
      this.fetchImpl = (...args) => fetch(...args);
    } else {
      const opts = syntheticStoreOrOpts ?? {};
      this.store = opts.syntheticStore;
      this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
      this.forceDemo = opts.forceDemo;
    }
    this.standalonePreview = Boolean(this.store);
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
      const res = await this.fetchJson<{ csrfToken?: string }>('/auth/csrf', undefined, 1500, signal);
      this.checkSession(generation, signal);
      if (res?.csrfToken) {
        this.csrfToken = res.csrfToken;
        return this.csrfToken;
      }
    } catch (err) {
      if (required) throw err;
      // CSRF endpoint may be absent in local-dev synthetic server mode
    }
    if (required) throw new Error('Unable to verify this session. Sign in again and retry the upload.');
    return null;
  }

  private async fetchJson<T>(
    url: string,
    init?: RequestInit,
    timeoutMs = 5000,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    const generation = this.sessionGeneration;
    const method = (init?.method ?? 'GET').toUpperCase();
    const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

    const headers: Record<string, string> = {
      ...((init?.headers as Record<string, string> | undefined) ?? {}),
    };
    // Let fetch generate multipart/form-data with its matching boundary.
    const multipart = init?.body instanceof FormData;
    if (!multipart && (isMutation || init?.body !== undefined)) {
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    }

    if (isMutation && this.mode === 'live') {
      const token = await this.ensureCsrfToken(externalSignal, multipart && this.cookieSession);
      if (token) {
        headers['X-CSRF-Token'] = token;
      }
    }

    const { signal, cleanup } = combineSignals(timeoutMs, externalSignal);
    try {
      this.checkSession(generation, signal);
      const res = await this.fetchImpl(url, {
        ...init,
        credentials: 'same-origin',
        headers,
        signal,
      });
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
        if (url === '/health' && contentType.includes('text/html') && text.includes('<title>Vellum')) {
          throw new StaticPreviewResponse('Standalone Vellum preview');
        }
        throw new Error('Unexpected response from the server.');
      }
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      cleanup();
    }
  }

  private async fetchEnabledProviders(signal?: AbortSignal): Promise<string[] | null> {
    try {
      const data = await this.fetchJson<{ enabledProviders?: string[]; providers?: Array<string | { provider: string; configured?: boolean }> }>(
        '/auth/providers',
        undefined,
        2000,
        signal,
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
    if (this.forceDemo === true || (this.forceDemo === undefined && isExplicitDemoQuery())) {
      this.standalonePreview = true;
      this.probed = true;
      this.mode = 'synthetic';
    }

    if (!this.probed) {
      try {
        const health = await this.fetchJson<{ ok?: boolean }>('/health', undefined, 1500, signal);
        this.checkSession(generation, signal);
        if (health?.ok !== true) throw new Error('Unexpected health response from the server.');
        this.mode = 'live';
      } catch (err) {
        // A cancelled React mount must not lock the next mount into demo mode.
        this.checkSession(generation, signal);
        if (err instanceof ApiHttpError) {
          // An HTTP status establishes that the server is reachable.
          this.mode = 'live';
        } else if (err instanceof StaticPreviewResponse || err instanceof TypeError) {
          this.standalonePreview ||= err instanceof StaticPreviewResponse;
          this.mode = 'synthetic';
        } else {
          throw err;
        }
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

    try {
      const data = await this.fetchJson<{
        authenticated?: boolean;
        principal?: PrincipalContext;
        enabledProviders?: string[];
        providers?: FederatedProviderStatus[];
        tokens?: TokenSummaryDTO[];
      }>('/api/auth/session', undefined, 3000, signal);

      const enabledFromEndpoint = await providersPromise;
      this.checkSession(generation, signal);
      const enabledList = enabledFromEndpoint ?? data.enabledProviders ?? [];
      const providers =
        enabledFromEndpoint !== null
          ? buildProviderStatuses(enabledList)
          : data.providers ?? buildProviderStatuses(enabledList);

      if (data.authenticated === false || !data.principal) {
        this.csrfToken = null;
        return {
          authenticated: false,
          mode: 'live',
          allowlistMode: 'single-user-fail-closed',
          principal: null,
          providers,
          tokens: [],
        };
      }

      this.cookieSession = data.principal.authMethod !== 'api_token';
      void this.ensureCsrfToken(signal);
      return {
        authenticated: true,
        mode: 'live',
        allowlistMode: 'single-user-fail-closed',
        principal: data.principal,
        providers,
        tokens: Array.isArray(data.tokens) ? data.tokens : [],
      };
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        const enabledFromEndpoint = await providersPromise;
        this.checkSession(generation, signal);
        this.csrfToken = null;
        return {
          authenticated: false,
          mode: 'live',
          allowlistMode: 'single-user-fail-closed',
          principal: null,
          providers: buildProviderStatuses(enabledFromEndpoint ?? []),
          tokens: [],
        };
      }
      // Never silently switch a live client into synthetic mode on HTTP/server errors
      throw err;
    }
  }

  async logout(): Promise<{ ok: boolean; mode: ClientMode; error?: string }> {
    if (this.mode === 'live') {
      try {
        await this.fetchJson('/auth/logout', { method: 'POST', body: '{}' }, 3000);
        this.sessionGeneration++;
        this.csrfToken = null;
        this.cookieSession = false;
        return { ok: true, mode: 'live' };
      } catch (err) {
        return {
          ok: false,
          mode: 'live',
          error: err instanceof Error ? err.message : 'Unable to sign out.',
        };
      }
    }
    this.sessionGeneration++;
    this.store?.releaseOriginals();
    this.store = undefined;
    return { ok: true, mode: 'synthetic' };
  }

  async listSpaces(signal?: AbortSignal): Promise<SpaceRecord[]> {
    if (this.mode === 'live') {
      const res = await this.fetchJson<{ spaces?: SpaceRecord[] } | SpaceRecord[]>(
        '/api/spaces',
        undefined,
        5000,
        signal,
      );
      return Array.isArray(res) ? res : (res.spaces ?? []);
    }
    return this.synthetic.listSpaces();
  }

  async getOverview(spaceId: string, signal?: AbortSignal): Promise<ViewerOverviewResponse> {
    if (this.mode === 'live') {
      return await this.fetchJson<ViewerOverviewResponse>(
        `/api/spaces/${encodeURIComponent(spaceId)}/overview`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.getOverview(spaceId);
  }

  async getGraph(spaceId: string, signal?: AbortSignal): Promise<GraphResponse> {
    if (this.mode === 'live') {
      return await this.fetchJson<GraphResponse>(
        `/api/spaces/${encodeURIComponent(spaceId)}/graph`,
        undefined,
        5000,
        signal,
      );
    }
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
      return await this.fetchJson<SearchResponse>(
        `/api/spaces/${encodeURIComponent(spaceId)}/search?${params.toString()}`,
        undefined,
        5000,
        opts?.signal,
      );
    }
    return this.synthetic.search(spaceId, query, opts);
  }

  async listSources(
    spaceId: string,
    signal?: AbortSignal,
  ): Promise<{ sources: SourceRecord[]; withheldCount: number }> {
    if (this.mode === 'live') {
      return await this.fetchJson<{ sources: SourceRecord[]; withheldCount: number }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/sources`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.listSources(spaceId);
  }

  async getSource(
    spaceId: string,
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<{ source: SourceRecord; rawContent: string } | null> {
    if (this.mode === 'live') {
      return await this.fetchJson<{ source: SourceRecord; rawContent: string }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/sources/${encodeURIComponent(sourceId)}`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.getSource(spaceId, sourceId);
  }

  async addSource(input: AddSourceInput): Promise<AddSourceResult> {
    if (this.mode === 'live') {
      const { spaceId, ...body } = input;
      return await this.fetchJson<AddSourceResult>(
        `/api/spaces/${encodeURIComponent(spaceId)}/sources`,
        { method: 'POST', body: JSON.stringify(body) },
        8000,
      );
    }
    // An unreachable server is not permission to keep the owner's words only in this tab.
    if (!this.standalonePreview) {
      throw new Error('Cannot reach the server. Reconnect or explicitly open demo mode to try a local addition.');
    }
    return this.synthetic.addSource(input);
  }

  async uploadFileSource(input: UploadFileInput): Promise<AddFileSourceResult> {
    if (this.mode === 'synthetic') {
      if (!this.standalonePreview) {
        throw new Error('Cannot reach the server. Reconnect or explicitly open demo mode to try a local upload.');
      }
      return this.synthetic.uploadFileSource(input);
    }
    const { spaceId, file, title, sensitivity, why, autoEnqueue = true } = input;
    const problem = fileProblem(file);
    if (problem) throw new Error(problem);
    const body = new FormData();
    const mime = fileMime(file);
    body.append('file', mime === file.type ? file : new File([file], file.name, { type: mime }));
    body.append('title', title?.trim() || file.name);
    body.append('sensitivity', sensitivity);
    body.append('why', why.trim());
    body.append('autoEnqueue', String(autoEnqueue));
    return this.fetchJson<AddFileSourceResult>(
      `/api/spaces/${encodeURIComponent(spaceId)}/files`,
      { method: 'POST', body },
      120_000,
    );
  }

  getSourceFileUrl(spaceId: string, sourceId: string, inline = false): string {
    if (this.mode === 'synthetic') return this.synthetic.getSourceFileUrl(spaceId, sourceId, inline);
    return `/api/spaces/${encodeURIComponent(spaceId)}/sources/${encodeURIComponent(sourceId)}/file${inline ? '?disposition=inline' : ''}`;
  }

  async listEntities(
    spaceId: string,
    signal?: AbortSignal,
  ): Promise<{ entities: EntityRecord[]; withheldCount: number }> {
    if (this.mode === 'live') {
      return await this.fetchJson<{ entities: EntityRecord[]; withheldCount: number }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/entities`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.listEntities(spaceId);
  }

  async getEntity(
    spaceId: string,
    entityId: string,
    signal?: AbortSignal,
  ): Promise<{ entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] } | null> {
    if (this.mode === 'live') {
      return await this.fetchJson<{ entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/entities/${encodeURIComponent(entityId)}`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.getEntity(spaceId, entityId);
  }

  async listClaims(
    spaceId: string,
    opts?: { entityId?: string; reviewState?: ClaimRecord['reviewState']; signal?: AbortSignal },
  ): Promise<{ claims: ClaimRecord[]; withheldCount: number }> {
    if (this.mode === 'live') {
      const params = new URLSearchParams();
      if (opts?.entityId) params.set('entityId', opts.entityId);
      if (opts?.reviewState) params.set('reviewState', opts.reviewState);
      const qs = params.toString();
      return await this.fetchJson<{ claims: ClaimRecord[]; withheldCount: number }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/claims${qs ? `?${qs}` : ''}`,
        undefined,
        5000,
        opts?.signal,
      );
    }
    return this.synthetic.listClaims(spaceId, opts);
  }

  async listReviews(
    spaceId: string,
    status?: ReviewRecord['status'],
    signal?: AbortSignal,
  ): Promise<ReviewRecord[]> {
    if (this.mode === 'live') {
      const qs = status ? `?status=${encodeURIComponent(status)}` : '';
      const res = await this.fetchJson<{ reviews: ReviewRecord[] }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/reviews${qs}`,
        undefined,
        5000,
        signal,
      );
      return res.reviews;
    }
    return this.synthetic.listReviews(spaceId, status);
  }

  async resolveReview(
    spaceId: string,
    reviewId: string,
    payload: { optionId: string; note?: string; why: string },
  ): Promise<{ review: ReviewRecord; auditEntryId: string }> {
    if (this.mode === 'live') {
      return await this.fetchJson<{ review: ReviewRecord; auditEntryId: string }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/reviews/${encodeURIComponent(reviewId)}/resolve`,
        { method: 'POST', body: JSON.stringify(payload) },
        8000,
      );
    }
    return this.synthetic.resolveReview(spaceId, reviewId, payload);
  }

  async getQueue(
    spaceId: string,
    status?: WorkItemStatus,
    signal?: AbortSignal,
  ): Promise<{ stats: QueueStats; items: WorkItem[] }> {
    if (this.mode === 'live') {
      const qs = status ? `?status=${encodeURIComponent(status)}` : '';
      return await this.fetchJson<{ stats: QueueStats; items: WorkItem[] }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/queue${qs}`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.getQueue(spaceId, status);
  }

  async requeueWorkItem(
    spaceId: string,
    workItemId: string,
    why: string,
  ): Promise<{ workItem: WorkItem; auditEntryId: string }> {
    if (this.mode === 'live') {
      return await this.fetchJson<{ workItem: WorkItem; auditEntryId: string }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/queue/${encodeURIComponent(workItemId)}/requeue`,
        { method: 'POST', body: JSON.stringify({ why }) },
        8000,
      );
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
      const qs = params.toString();
      return await this.fetchJson<AuditQueryResult>(
        `/api/spaces/${encodeURIComponent(filter.spaceId)}/audit${qs ? `?${qs}` : ''}`,
        undefined,
        5000,
        signal,
      );
    }
    return this.synthetic.queryAudit(filter);
  }
}

export const vellumClient = new VellumApiClient();
