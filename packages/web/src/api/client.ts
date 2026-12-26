import type {
  AddSourceInput,
  AddSourceResult,
  AuditQueryFilter,
  AuditQueryResult,
  ClaimRecord,
  EntityRecord,
  GraphResponse,
  LinkRecord,
  QueueStats,
  ReviewRecord,
  SearchResponse,
  SourceRecord,
  SpaceRecord,
  ViewerOverviewResponse,
  WorkItem,
  WorkItemStatus,
} from '@vellum/core';
import {
  createSyntheticStore,
  type SessionInfo,
  type SyntheticStore,
} from '../data/syntheticFallback';

export type ClientMode = 'live' | 'synthetic';

export function getAuthLoginUrl(provider: 'microsoft' | 'google' | 'apple'): string {
  return `/auth/login/${encodeURIComponent(provider)}`;
}

export class VellumApiClient {
  private mode: ClientMode = 'synthetic';
  private probed = false;
  private csrfToken: string | null = null;
  private synthetic: SyntheticStore;

  constructor(syntheticStore?: SyntheticStore) {
    this.synthetic = syntheticStore ?? createSyntheticStore();
  }

  getMode(): ClientMode {
    return this.mode;
  }

  getCsrfToken(): string | null {
    return this.csrfToken;
  }

  private async ensureCsrfToken(): Promise<string | null> {
    if (this.mode !== 'live') return null;
    if (this.csrfToken) return this.csrfToken;
    try {
      const res = await this.fetchJson<{ csrfToken?: string }>('/auth/csrf', undefined, 1500);
      if (res?.csrfToken) {
        this.csrfToken = res.csrfToken;
        return this.csrfToken;
      }
    } catch {
      // Gracefully ignore when CSRF endpoint is unavailable
    }
    return null;
  }

  private async fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 2200): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const method = (init?.method ?? 'GET').toUpperCase();
    const isMutation = method === 'POST' || method === 'PUT' || method === 'DELETE';

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((init?.headers as Record<string, string> | undefined) ?? {}),
    };

    if (isMutation && this.mode === 'live') {
      const token = await this.ensureCsrfToken();
      if (token) {
        headers['X-CSRF-Token'] = token;
      }
    }

    try {
      const res = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        throw new Error('Non-JSON response (standalone static mode)');
      }
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async initSession(): Promise<SessionInfo> {
    if (!this.probed) {
      this.probed = true;
      try {
        const data = await this.fetchJson<Partial<SessionInfo> & { principal?: SessionInfo['principal'] }>(
          '/api/auth/session',
          undefined,
          1200,
        );
        if (data && data.principal) {
          this.mode = 'live';
          void this.ensureCsrfToken();
          const fallback = this.synthetic.getSession();
          return {
            authenticated: true,
            mode: 'live',
            allowlistMode: 'single-user-fail-closed',
            principal: data.principal,
            providers: data.providers ?? fallback.providers,
            tokens: data.tokens ?? fallback.tokens,
          };
        }
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.getSession();
  }

  async logout(): Promise<{ ok: boolean; mode: ClientMode }> {
    if (this.mode === 'live') {
      try {
        await this.fetchJson('/auth/logout', { method: 'POST' }, 2000);
        this.csrfToken = null;
        return { ok: true, mode: 'live' };
      } catch {
        return { ok: false, mode: 'live' };
      }
    }
    return { ok: true, mode: 'synthetic' };
  }

  async listSpaces(): Promise<SpaceRecord[]> {
    if (this.mode === 'live') {
      try {
        const res = await this.fetchJson<{ spaces?: SpaceRecord[] } | SpaceRecord[]>('/api/spaces');
        return Array.isArray(res) ? res : (res.spaces ?? []);
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.listSpaces();
  }

  async getOverview(spaceId: string): Promise<ViewerOverviewResponse> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<ViewerOverviewResponse>(
          `/api/spaces/${encodeURIComponent(spaceId)}/overview`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.getOverview(spaceId);
  }

  async getGraph(spaceId: string): Promise<GraphResponse> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<GraphResponse>(`/api/spaces/${encodeURIComponent(spaceId)}/graph`);
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.getGraph(spaceId);
  }

  async search(
    spaceId: string,
    query: string,
    opts?: { kinds?: Array<'entity' | 'claim' | 'source'>; limit?: number },
  ): Promise<SearchResponse> {
    if (this.mode === 'live') {
      try {
        const params = new URLSearchParams({ q: query });
        if (opts?.kinds?.length) params.set('kinds', opts.kinds.join(','));
        if (opts?.limit) params.set('limit', String(opts.limit));
        return await this.fetchJson<SearchResponse>(
          `/api/spaces/${encodeURIComponent(spaceId)}/search?${params.toString()}`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.search(spaceId, query, opts);
  }

  async listSources(spaceId: string): Promise<{ sources: SourceRecord[]; withheldCount: number }> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<{ sources: SourceRecord[]; withheldCount: number }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/sources`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.listSources(spaceId);
  }

  async getSource(
    spaceId: string,
    sourceId: string,
  ): Promise<{ source: SourceRecord; rawContent: string } | null> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<{ source: SourceRecord; rawContent: string }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/sources/${encodeURIComponent(sourceId)}`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.getSource(spaceId, sourceId);
  }

  async addSource(input: AddSourceInput): Promise<AddSourceResult> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<AddSourceResult>(
          `/api/spaces/${encodeURIComponent(input.spaceId)}/sources`,
          { method: 'POST', body: JSON.stringify(input) },
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.addSource(input);
  }

  async listEntities(spaceId: string): Promise<{ entities: EntityRecord[]; withheldCount: number }> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<{ entities: EntityRecord[]; withheldCount: number }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/entities`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.listEntities(spaceId);
  }

  async getEntity(
    spaceId: string,
    entityId: string,
  ): Promise<{ entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] } | null> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<{ entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/entities/${encodeURIComponent(entityId)}`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.getEntity(spaceId, entityId);
  }

  async listClaims(
    spaceId: string,
    opts?: { entityId?: string; reviewState?: ClaimRecord['reviewState'] },
  ): Promise<{ claims: ClaimRecord[]; withheldCount: number }> {
    if (this.mode === 'live') {
      try {
        const params = new URLSearchParams();
        if (opts?.entityId) params.set('entityId', opts.entityId);
        if (opts?.reviewState) params.set('reviewState', opts.reviewState);
        const qs = params.toString();
        return await this.fetchJson<{ claims: ClaimRecord[]; withheldCount: number }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/claims${qs ? `?${qs}` : ''}`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.listClaims(spaceId, opts);
  }

  async listReviews(spaceId: string, status?: ReviewRecord['status']): Promise<ReviewRecord[]> {
    if (this.mode === 'live') {
      try {
        const qs = status ? `?status=${encodeURIComponent(status)}` : '';
        const res = await this.fetchJson<{ reviews: ReviewRecord[] }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/reviews${qs}`,
        );
        return res.reviews;
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.listReviews(spaceId, status);
  }

  async resolveReview(
    spaceId: string,
    reviewId: string,
    payload: { optionId: string; note?: string; why: string },
  ): Promise<{ review: ReviewRecord; auditEntryId: string }> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<{ review: ReviewRecord; auditEntryId: string }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/reviews/${encodeURIComponent(reviewId)}/resolve`,
          { method: 'POST', body: JSON.stringify(payload) },
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.resolveReview(spaceId, reviewId, payload);
  }

  async getQueue(spaceId: string, status?: WorkItemStatus): Promise<{ stats: QueueStats; items: WorkItem[] }> {
    if (this.mode === 'live') {
      try {
        const qs = status ? `?status=${encodeURIComponent(status)}` : '';
        return await this.fetchJson<{ stats: QueueStats; items: WorkItem[] }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/queue${qs}`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.getQueue(spaceId, status);
  }

  async requeueWorkItem(
    spaceId: string,
    workItemId: string,
    why: string,
  ): Promise<{ workItem: WorkItem; auditEntryId: string }> {
    if (this.mode === 'live') {
      try {
        return await this.fetchJson<{ workItem: WorkItem; auditEntryId: string }>(
          `/api/spaces/${encodeURIComponent(spaceId)}/queue/${encodeURIComponent(workItemId)}/requeue`,
          { method: 'POST', body: JSON.stringify({ why }) },
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.requeueWorkItem(spaceId, workItemId, why);
  }

  async queryAudit(filter: AuditQueryFilter): Promise<AuditQueryResult> {
    if (this.mode === 'live') {
      try {
        const params = new URLSearchParams();
        if (filter.action) params.set('action', filter.action);
        if (filter.connectionId) params.set('connectionId', filter.connectionId);
        if (filter.text) params.set('text', filter.text);
        if (filter.subjectId) params.set('subjectId', filter.subjectId);
        if (filter.limit) params.set('limit', String(filter.limit));
        const qs = params.toString();
        return await this.fetchJson<AuditQueryResult>(
          `/api/spaces/${encodeURIComponent(filter.spaceId)}/audit${qs ? `?${qs}` : ''}`,
        );
      } catch {
        this.mode = 'synthetic';
      }
    }
    return this.synthetic.queryAudit(filter);
  }
}

export const vellumClient = new VellumApiClient();
