import { createHash, randomUUID } from 'node:crypto';
import type { AddSourceInput, AddSourceResult, PrincipalContext, SourceRecord } from '@vellum/core';
import { textSourceTitle } from '../../../core/src/sourceTitle.js';
import { InMemorySpaceStore } from '../../../core/src/inMemoryStore.js';
import type { Partition } from '../../../core/src/partition.js';

// Preserve the adapter's XML envelope around core's fenced text.
function envelope(id: string, content: string) {
  return `<untrusted-source id="${id}">\n${content}\n</untrusted-source>`;
}

/**
 * Run the real query, review, queue and audit code against fixed integration fixtures.
 * Keep the fake store's prefixed source IDs, opt-in extraction and missing-space error.
 */
export class StubSpaceStore extends InMemorySpaceStore {
  private readonly sourceIdempotency = new Map<string, AddSourceResult>();

  constructor(private readonly fixtures: Partition[]) {
    super();
    for (const partition of fixtures) this.installFixture(partition);
  }

  getAllAuditEntries() {
    return this.fixtures.flatMap(partition => partition.audit);
  }

  override async getSourcePassage(...args: Parameters<InMemorySpaceStore['getSourcePassage']>) {
    const result = await super.getSourcePassage(...args);
    return result && { ...result, passage: envelope(result.sourceId, result.passage) };
  }

  override async claimWork(...args: Parameters<InMemorySpaceStore['claimWork']>) {
    const result = await super.claimWork(...args);
    if (!result) return null;
    for (const source of result.sources) source.fencedContent = envelope(source.id, source.fencedContent);
    return result;
  }

  override async getOverview(principal: PrincipalContext, spaceId: string) {
    if (!await this.getSpace(principal.tenantId, spaceId)) throw new Error('Space not found');
    return super.getOverview(principal, spaceId);
  }

  override async addSource(principal: PrincipalContext, input: AddSourceInput): Promise<AddSourceResult> {
    const partition = this.fixtures.find(({ space }) =>
      space.tenantId === principal.tenantId && space.spaceId === input.spaceId);
    if (!partition) return super.addSource(principal, input);
    const key = input.idempotencyKey && JSON.stringify([principal.tenantId, input.spaceId, input.idempotencyKey]);
    const existing = key && this.sourceIdempotency.get(key);
    if (existing) return { ...existing, idempotentReplay: true };

    const now = new Date().toISOString();
    const id = 'src_' + randomUUID().slice(0, 8);
    const contentHash = createHash('sha256').update(input.content, 'utf8').digest('hex');
    const record: SourceRecord = {
      tenantId: principal.tenantId,
      spaceId: input.spaceId,
      id,
      title: textSourceTitle(input),
      kind: input.kind ?? 'note',
      origin: input.origin ?? 'mcp',
      status: principal.trustedDirectAdd ? 'accepted' : 'pending_review',
      authoredByAgent: input.authoredByAgent ?? false,
      addedBy: principal.principalId,
      connectionId: principal.connectionId,
      contentHash,
      byteLength: Buffer.byteLength(input.content, 'utf8'),
      blobRef: `blobs/${principal.tenantId}/${input.spaceId}/${id}.txt`,
      preview: input.content.slice(0, 140),
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
    };
    partition.saveSource({ source: record, rawContent: input.content });

    let workItemId: string | undefined;
    if (input.autoEnqueueExtract) {
      const enqueued = await this.enqueueWork(principal, {
        spaceId: input.spaceId,
        type: 'extract_source',
        inputRefs: [id],
        why: `Auto-extract source ${id}: ${input.why}`,
      });
      workItemId = enqueued.workItem.id;
    }

    const audit = await this.appendAudit({
      tenantId: principal.tenantId,
      spaceId: input.spaceId,
      action: 'kb.source.add',
      principalId: principal.principalId,
      connectionId: principal.connectionId,
      why: input.why,
      subjectIds: { sourceId: id, workItemId },
      outcome: 'ok',
      serverSeen: { byteLength: record.byteLength, contentHash },
    });

    const result: AddSourceResult = {
      source: record,
      workItemId,
      idempotentReplay: false,
      auditEntryId: audit.id,
    };
    if (key) this.sourceIdempotency.set(key, result);
    return result;
  }
}
