import type {
  AddFileSourceResult, AddSourceInput, AddSourceResult, AuditQueryFilter, AuditQueryResult,
  ClaimRecord, EntityPageResult, EntityRecord, GraphResponse, LinkRecord, McpConnectionRecord,
  UpdateConnectionGrantsInput, QueueStats, RequeueWorkResult, ResolveReviewInput, SourceApprovalBatchInput,
  SourceApprovalBatchResult, ResolveReviewResult, ReviewRecord, SearchOptions, SearchResponse, SourceRecord,
  SpaceRecord, CreateSpaceInput, ViewerOverviewResponse, WorkItem, WorkItemStatus, UndoWorkCommitResult,
} from '@vellum/core';
import { fileMime, fileProblem, type UploadFileInput } from '../lib/sourceFiles';
import { ApiHttpError } from './http';
import { ViewerSession } from './session';

type Query = Record<string, string | number | undefined>;

function spaceUrl(spaceId: string, resource: string, query?: Query): string {
  const path = `/api/spaces/${encodeURIComponent(spaceId)}/${resource}`;
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `${path}?${params}` : path;
}

function sourceUrl(spaceId: string, sourceId: string): string {
  return spaceUrl(spaceId, `sources/${encodeURIComponent(sourceId)}`);
}

export class VellumApiClient extends ViewerSession {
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
      const { connection } = await this.writeVerified<{ connection: McpConnectionRecord }>(path, input, 'PATCH');
      return connection;
    }
    return this.synthetic.updateConnectionGrants(connectionId, input);
  }

  async revokeConnection(connectionId: string, why?: string): Promise<McpConnectionRecord> {
    if (this.mode === 'live') {
      const path = `/api/connections/${encodeURIComponent(connectionId)}/revoke`;
      const { connection } = await this.writeVerified<{ connection: McpConnectionRecord }>(path, { why });
      return connection;
    }
    return this.synthetic.revokeConnection(connectionId, why);
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
    if (this.mode === 'live') {
      const { space } = await this.writeVerified<{ space: SpaceRecord }>('/api/spaces', input);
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
    opts?: Omit<SearchOptions, 'why'> & { signal?: AbortSignal },
  ): Promise<SearchResponse> {
    if (this.mode === 'live') {
      const params = {
        q: query,
        kinds: opts?.kinds?.length ? opts.kinds.join(',') : undefined,
        limit: opts?.limit || undefined,
        cursor: opts?.cursor || undefined,
        currentOnly: opts?.currentOnly ? 'true' : undefined,
        since: opts?.since || undefined,
        until: opts?.until || undefined,
        sortBy: opts?.sortBy && opts.sortBy !== 'relevance' ? opts.sortBy : undefined,
      };
      return this.fetchJson(spaceUrl(spaceId, 'search', params), opts?.signal);
    }
    return this.synthetic.search(spaceId, query, opts);
  }

  async listSources(spaceId: string, signal?: AbortSignal): Promise<{ sources: SourceRecord[] }> {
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
    if (why?.trim()) body.append('why', why.trim());
    if (url) body.append('url', url);
    if (capturedAt) body.append('capturedAt', capturedAt);
    body.append('autoEnqueue', String(autoEnqueue));
    return this.post(spaceUrl(spaceId, 'files'), body, 120_000);
  }

  getSourceFileUrl(spaceId: string, sourceId: string, inline = false): string {
    if (this.mode === 'synthetic') return this.synthetic.getSourceFileUrl(spaceId, sourceId, inline);
    return `${sourceUrl(spaceId, sourceId)}/file${inline ? '?disposition=inline' : ''}`;
  }

  async listEntities(spaceId: string, signal?: AbortSignal): Promise<{ entities: EntityRecord[] }> {
    if (this.mode === 'live') return this.fetchJson(spaceUrl(spaceId, 'entities'), signal);
    return this.synthetic.listEntities(spaceId);
  }

  async getEntityPage(spaceId: string, entityId: string, signal?: AbortSignal, maxBytes?: number): Promise<EntityPageResult> {
    if (this.mode !== 'live') return this.synthetic.getEntityPage(spaceId, entityId, maxBytes);
    return this.fetchJson(spaceUrl(spaceId, `entities/${encodeURIComponent(entityId)}/page`, { maxBytes }), signal);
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
      const params = { entityId: opts?.entityId || undefined, reviewState: opts?.reviewState || undefined };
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
      const params = status ? { status } : undefined;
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
      const params = status ? { status } : undefined;
      return this.fetchJson(spaceUrl(spaceId, 'queue', params), signal);
    }
    return this.synthetic.getQueue(spaceId, status);
  }

  async requeueWorkItem(
    spaceId: string,
    workItemId: string,
    why?: string,
  ): Promise<RequeueWorkResult> {
    if (this.mode === 'live') {
      return this.post(spaceUrl(spaceId, `queue/${encodeURIComponent(workItemId)}/requeue`), { why });
    }
    return this.synthetic.requeueWorkItem(spaceId, workItemId, why);
  }

  /** A refusal because later work depends on the commit is a result (`undone: false`), not an error. */
  async undoWorkCommit(spaceId: string, workItemId: string, why: string): Promise<UndoWorkCommitResult> {
    if (this.mode !== 'live') return this.synthetic.undoWorkCommit(spaceId, workItemId, why);
    try {
      const path = spaceUrl(spaceId, `work/${encodeURIComponent(workItemId)}/undo`);
      return await this.writeVerified<UndoWorkCommitResult>(path, { why });
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 409) {
        const body = err.body as Partial<UndoWorkCommitResult> | undefined;
        if (body?.undone === false) return body as UndoWorkCommitResult;
      }
      throw err;
    }
  }

  async queryAudit(filter: AuditQueryFilter, signal?: AbortSignal): Promise<AuditQueryResult> {
    if (this.mode === 'live') {
      const params = {
        action: filter.action || undefined,
        principalId: filter.principalId || undefined,
        connectionId: filter.connectionId || undefined,
        text: filter.text?.trim() || undefined,
        subjectId: filter.subjectId?.trim() || undefined,
        since: filter.since || undefined,
        until: filter.until || undefined,
        hideReads: filter.hideReads ? 'true' : undefined,
        limit: filter.limit || undefined,
        cursor: filter.cursor || undefined,
      };
      return this.fetchJson(spaceUrl(filter.spaceId, 'audit', params), signal);
    }
    return this.synthetic.queryAudit(filter);
  }
}

export const vellumClient = new VellumApiClient();
