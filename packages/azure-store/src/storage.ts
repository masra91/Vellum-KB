import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChangedRecord, EntityMergeHistory, PendingArtifact } from '@vellum/core';
import type { PendingEntityMerge } from './entityMergeSettlement.js';
import type { PendingReading } from './queueShared.js';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { TableTransaction, type TableClient } from '@azure/data-tables';
import {
  CHANGE_KINDS, changeGeneration, recordChange, generationList, initialGeneration, citedTextVersions, currentAuditOutcome, currentTextVersion, newUlid, pageAnchors, payloadSha256 as hashInput,
  sanitizeWorkItem, sourceSummary, textHistory, textVersionFile, verifyQuoteInSource, withoutLegacyLabels,
  withoutTextHistory,
} from '@vellum/core';
import type { ContainerClient } from '@azure/storage-blob';
import type {
  AuditEntry,
  ChangeItem,
  ClaimRecord,
  ConnectionScope,
  DirectiveRecord,
  EntityRecord,
  GraphGeneration,
  LinkRecord,
  PrincipalContext,
  ReviewRecord,
  SourceDescription,
  SourceRecord,
  SourceTextVersion,
  SpaceRecord,
  WorkItem,
} from '@vellum/core/contracts';
import { authorize, members } from './access.js';

export { members };

export type Storage = {
  table: TableClient;
  container: ContainerClient;
  tokens?: TableClient;
  now?: () => number;
};
export const id = randomUUID;
export function digest(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}
export { hashInput };
export function check(test: unknown, reason: string): asserts test {
  if (!test) throw new Error(reason);
}
function validSegment(s: string) {
  return typeof s === 'string' && /^[a-zA-Z0-9_.:@-]{1,180}$/.test(s) &&
    !s.includes('__') && !s.endsWith('.') && !s.endsWith('_');
}
export function segment(s: string) {
  check(validSegment(s), 'Invalid storage identifier');
  return s;
}
export const partition = (t: string, s: string) => segment(t) + '__' + segment(s);
export function status(e: unknown) {
  return (e as { statusCode?: number })?.statusCode;
}
export function isMissingEntity(error: unknown) {
  const storageError = error as { code?: string; details?: { odataError?: { code?: string } } };
  const code = storageError?.details?.odataError?.code ?? storageError?.code;
  return status(error) === 404 && code === 'ResourceNotFound';
}
export async function retry<T>(fn: () => Promise<T>) {
  for (let n = 0; ; n++)
    try {
      return await fn();
    } catch (e) {
      if (n >= 5 || ![409, 412].includes(status(e) ?? 0)) throw e;
      await sleep(5 * 2 ** n + Math.random() * 15);
    }
}

/** Stage uncommitted blocks as they arrive. Only end the stream (publishing the
 * immutable blob) after validation, replay and quota checks have succeeded. */
export function stageBlob(container: ContainerClient, path: string, contentType: string) {
  const blob = container.getBlockBlobClient(path);
  const stream = new PassThrough();
  const metadata = { contentType, sha256: '' };
  const uploaded = blob.uploadStream(stream, 1024 * 1024, 2, {
    conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: contentType }, metadata,
  });
  // Unblock a producer waiting for drain if a block fails.
  void uploaded.catch(error => stream.destroy(error));
  return {
    async write(chunk: Uint8Array) {
      if (stream.destroyed) await uploaded;
      if (!stream.write(chunk)) await once(stream, 'drain');
    },
    async commit(sha256: string) {
      metadata.sha256 = sha256;
      stream.end();
      await uploaded;
    },
    abort() {
      if (!stream.writableEnded) stream.destroy(new Error('Upload discarded'));
    },
  };
}

export class BlobIntegrityError extends Error {
  constructor() { super('Source integrity failure'); }
}

/** Hold back the final chunk so a corrupt download cannot look complete. */
export async function* verifiedBlob(container: ContainerClient, path: string, sha256: string, size: number) {
  const response = await container.getBlobClient(path).download();
  const body = response.readableStreamBody;
  check(body, 'Missing blob stream');
  const hash = createHash('sha256');
  let length = 0;
  let last: Buffer | undefined;
  for await (const chunk of body) {
    check(Buffer.isBuffer(chunk), 'Invalid blob chunk');
    length += chunk.length;
    if (length > size) throw new BlobIntegrityError();
    hash.update(chunk);
    if (last) yield last;
    last = chunk;
  }
  if (length !== size || hash.digest('hex') !== sha256) throw new BlobIntegrityError();
  if (last) yield last;
}

export async function immutable(
  container: ContainerClient,
  path: string,
  data: Buffer,
  contentType?: string,
) {
  const blob = container.getBlockBlobClient(path);
  try {
    await blob.upload(data, data.length, {
      conditions: { ifNoneMatch: '*' },
      blobHTTPHeaders: contentType ? { blobContentType: contentType } : undefined,
      metadata: contentType ? { contentType, sha256: digest(data) } : undefined,
    });
  } catch (e) {
    if (![409, 412].includes(status(e) ?? 0)) throw e;
    check((await blob.downloadToBuffer()).equals(data), 'Immutable blob mismatch');
  }
}
// Page text can easily exceed a Table string property's 64 KiB limit. Keep
// large anchors as offsets into the integrity-checked text, including in receipts.
type StoredSource = SourceRecord & {
  pageRanges?: [page: number, start: number, end: number, section?: string][];
};
const sourceBudget = 28000;
export function compactPages(source: SourceRecord, text: string): StoredSource {
  const anchors = pageAnchors(source.pages, text);
  if (!anchors) return compactHistory(source);
  const characters = anchors.reduce((sum, { startOffset, endOffset }) => sum + endOffset - startOffset, 0);
  if (characters < 24000 && JSON.stringify(source.pages).length < 24000) {
    const compact = compactHistory(source);
    if (JSON.stringify(compact).length <= sourceBudget) return compact;
  }
  const pageRanges: NonNullable<StoredSource['pageRanges']> = anchors.map(({ page, startOffset, endOffset, section }) =>
    section === undefined ? [page, startOffset, endOffset] : [page, startOffset, endOffset, section]);
  return compactHistory({ ...source, pages: undefined, pageRanges });
}
// The history shares the row (and an upload's receipt) with the current text's
// anchors. When space runs out, drop older versions' anchors first. They are only a
// convenience: the original or the job's saved result can supply them again.
function compactHistory(source: StoredSource): StoredSource {
  const textVersions = source.textVersions?.slice();
  if (!textVersions) return source;
  let size = JSON.stringify(source).length;
  for (const [i, { pages, ...version }] of textVersions.entries()) {
    if (size <= sourceBudget) break;
    if (!pages) continue;
    size -= JSON.stringify(pages).length;
    textVersions[i] = version;
  }
  return { ...source, textVersions };
}
type Records = {
  generation: GraphGeneration;
  source: StoredSource;
  entity: EntityRecord;
  claim: ClaimRecord;
  link: LinkRecord;
  review: ReviewRecord;
  entityMerge: EntityMergeHistory & { snapshotHash: string };
  directive: DirectiveRecord;
  work: WorkItem;
  audit: AuditEntry;
  receipt: { hash: string; result: unknown };
  head: SpaceRecord & {
    graphPublishedAt?: number;
    auditSequence?: number;
    indexHash?: string;
    pendingCorrection?: { directiveId: string; sequence: number };
    pendingEntityMerge?: PendingEntityMerge;
    pendingReadings?: PendingReading[];
    pendingUndo?: import('@vellum/core').UndoProjection & { sequence: number; generationId?: string };
  };
};
type Kind = keyof Records;
type RecordKind = Exclude<Kind, 'generation' | 'head' | 'entityMerge' | 'receipt' | 'audit'>;

// Earlier installations only stored the latest row sequence. Keep that
// starting point when the first journaled edit replaces a legacy row.
function legacyChange(batch: Map<string, ChangeItem>, kind: RecordKind, row: Stored) {
  const value = decode<RecordKind>(row);
  if (value.updatedSequence !== undefined) return;
  const date = 'updatedAt' in value ? value.updatedAt : value.createdAt;
  recordChange(batch, Math.max(1, row.sequence), date, kind === 'work' ? 'work_item' : kind, value);
}
type DescriptionFile = Omit<SourceDescription, 'text'> & { blobRef: string; sha256: string };
export type Stored = {
  data: string;
  sequence: number;
  etag: string;
  rowKey: string;
  textHash?: string;
  textStage?: string;
  undoData?: string;
  undoHash?: string;
  inactive?: boolean;
  highestTextVersion?: number;
  pendingFiles?: string;
  descriptionFiles?: string;
};
export type Actor = { principalId: string; connectionId: string };
export const system = { principalId: 'system', connectionId: 'maintenance' };
export function decode<K extends Kind>(row: Stored): Records[K] {
  // Rows written before sensitivity labels and confidence scores were removed keep the retired fields (and a column) until rewritten.
  const value = withoutLegacyLabels(JSON.parse(row.data));
  if (row.rowKey.startsWith('receipt!') && value.result?.source)
    value.result.source = withoutLegacyLabels(value.result.source);
  // Older audit JSON used a separate counter (or a wall clock for denials).
  // The table column has always held the partition's actual head sequence.
  if (row.rowKey.startsWith('audit!')) {
    value.sequence = row.sequence;
    value.outcome = currentAuditOutcome(value.outcome);
  }
  if (row.rowKey.startsWith('work!')) return sanitizeWorkItem(value) as Records[K];
  return value;
}
const key = (k: Kind, i: string) => k + '!' + i;
// Any 404 counts as absent here. Session revocation requires ResourceNotFound specifically.
export async function findRow<T extends object = Stored>(table: TableClient, pk: string, rk: string) {
  try {
    return await table.getEntity<T>(pk, rk);
  } catch (e) {
    if (status(e) !== 404) throw e;
  }
}
export function publicSpace(h: Records['head']): SpaceRecord {
  const { graphPublishedAt, auditSequence, indexHash, pendingCorrection, pendingUndo, pendingEntityMerge, pendingReadings, ...space } = h;
  return space;
}

// Mutations conditionally replace the head. Read-only operations verify their
// snapshot and append an audit without invalidating other readers' snapshots.
export class Tx {
  readonly tx = new TableTransaction();
  private readonly changes = new Map<string, ChangeItem>();
  private readonly baseline = new Map<string, ChangeItem>();
  private sequence?: number;
  readonly rows = new Map<string, Stored>();
  // Row replacement invalidates the cache by identity. Work and review rows
  // are edited in-place by transaction handlers and must be decoded afresh.
  private readonly decoded = new WeakMap<Stored, Records[Kind]>();
  // Only verified immutable content, per transaction and source object. A replacement
  // row decodes to a different object. Snapshot builds still stream via indexContent.
  private readonly texts = new WeakMap<SourceRecord, Map<number, string>>();
  readonly pk: string;
  readonly prefix: string;
  readonly auditId = newUlid();
  readonly now: string;
  readonly clock: () => number;
  head!: Records['head'];
  outcome: AuditEntry['outcome'] = 'ok';
  subjects: AuditEntry['subjectIds'] = {};
  seen: Record<string, unknown> = {};
  agent: AuditEntry['agentClaimed'] = {};
  leaseDeadline?: string;
  preview = false;
  skipAudit = false;
  constructor(
    readonly db: Storage,
    readonly tenantId: string,
    readonly spaceId: string,
    readonly actor: Actor,
  ) {
    this.pk = partition(tenantId, spaceId);
    this.prefix = tenantId + '/' + spaceId + '/';
    this.clock = db.now ?? Date.now;
    this.now = new Date(this.clock()).toISOString();
  }
  // Only derived rows use generation-local keys. The legacy keys are gen_0.
  private target?: string;
  get generationId() { return this.target ?? this.head.activeGenerationId ?? initialGeneration; }
  selectGraph(id: string) { this.target = id; }
  private storageKey(kind: Kind, id: string) {
    if (kind === 'entity' || kind === 'claim' || kind === 'link' || kind === 'entityMerge') {
      if (this.generationId !== initialGeneration) return key(kind, this.generationId + '!' + id);
    }
    return key(kind, id);
  }
  private inGraph(kind: Kind, row: Stored) {
    if (kind === 'entity' || kind === 'claim' || kind === 'link' || kind === 'entityMerge') {
      const prefix = this.storageKey(kind, '');
      return row.rowKey.startsWith(prefix) && !row.rowKey.includes('!', prefix.length);
    }
    if (kind === 'review') {
      const review = decode<'review'>(row);
      return !review.workItemId || !!review.answerSourceId ||
        (review.generationId ?? initialGeneration) === this.generationId;
    }
    return true;
  }

  async open() {
    const row = await findRow(this.db.table, this.pk, 'head!');
    if (!row) return false;
    this.rows.set(row.rowKey, row);
    this.head = decode<'head'>(row);
    this.head.activeGenerationId ??= initialGeneration;
    check(this.head.tenantId === this.tenantId && this.head.spaceId === this.spaceId, 'Invalid head partition');
    // Pre-journal writes (e.g. enqueue on an empty space) could leave the
    // head at zero. Reserve revision one before any reader or writer uses
    // the head. The next conditional head write persists it without a
    // separate migration transaction or rewriting the original records.
    if (this.head.headSequence === 0) {
      const kinds = CHANGE_KINDS.map(k => k === 'work_item' ? 'work' : k);
      const filter = this.kindFilter(kinds);
      for await (const record of this.db.table.listEntities<Stored>({ queryOptions: { filter, select: ['sequence'] } })) {
        if (record.sequence === 0) {
          this.head.headSequence = 1;
          break;
        }
      }
    }
    return true;
  }
  // Most operations only need the active pointer. Keep point reads independent
  // of rebuild count and leave gen_0 implicit until a space has a second graph.
  async loadGenerations() {
    if (this.head.generations) return; // legacy inline list or already loaded
    await this.load('generation');
    const generations = this.all('generation');
    if (generations.length) {
      generations.sort((a, b) => a.id === initialGeneration ? -1 : b.id === initialGeneration ? 1 :
        a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      this.head.generations = generations;
    } else {
      check(this.head.activeGenerationId === initialGeneration, 'Missing generation records');
      this.head.generations = generationList(this.head).generations;
    }
  }

  private async saveGenerations() {
    const { generations, ...compact } = this.head;
    const stored = this.row('head', '');
    const legacy = stored && decode<'head'>(stored).generations;
    if (legacy?.length && !this.preview) {
      // A legacy head can contain more rows than fit beside an ordinary write.
      // Stage only immutable copies of its original entries. Until the conditional
      // head replacement succeeds, readers still use the entire inline list.
      await this.load('generation');
      const missing = legacy.filter(g => !this.row('generation', g.id));
      while (missing.length) {
        const batch = new TableTransaction();
        for (const g of missing.splice(0, 90)) batch.createEntity({
          partitionKey: this.pk, rowKey: key('generation', g.id), data: JSON.stringify(g),
          sequence: stored!.sequence,
        });
        await this.db.table.submitTransaction(batch.actions);
      }
      await this.load('generation');
    }
    if (generations && !this.preview && (generations.length > 1 || legacy)) {
      for (const generation of generations) {
        if (this.row('generation', generation.id)?.data !== JSON.stringify(generation))
          this.put('generation', generation.id, generation);
      }
    }
    this.put('head', '', compact);
  }

  authorize(p: PrincipalContext, scope: ConnectionScope) {
    authorize(this.head, p, scope);
  }
  async load(...kinds: Kind[]) {
    return this.loadSince(undefined, ...kinds);
  }
  async loadPoint(kind: 'directive' | 'review' | 'source' | 'claim' | 'entity' | 'entityMerge' | 'work', id: string) {
    // Out-of-domain IDs cannot be stored. Match the old scan's missing result.
    if (!validSegment(id)) return;
    const row = await findRow(this.db.table, this.pk, this.storageKey(kind, id));
    if (row) this.rows.set(row.rowKey, row);
  }
  async loadSource(sourceId: string) {
    await this.loadPoint('source', segment(sourceId));
    return this.visibleSource(sourceId);
  }
  async readSource(sourceId: string) {
    this.subjects.sourceId = sourceId;
    await this.loadPoint('source', sourceId);
    const source = this.visibleSource(sourceId);
    if (!source && this.row('source', sourceId)) this.outcome = 'rejected';
    return source;
  }
  visibleSource(sourceId: string) {
    const source = this.get('source', sourceId);
    if (
      source &&
      source.id === sourceId &&
      source.tenantId === this.tenantId &&
      source.spaceId === this.spaceId
    )
      return source;
  }
  private kindFilter(kinds: Kind[]) {
    const ranges = kinds.map((k) => "(RowKey ge '" + k + "!' and RowKey lt '" + k + "~')").join(' or ');
    return "PartitionKey eq '" + this.pk + "' and (" + ranges + ')';
  }
  async loadSince(sequence: number | undefined, ...kinds: Kind[]) {
    if (sequence !== undefined && sequence === this.head.headSequence) return;
    const delta = sequence === undefined ? '' : ' and sequence gt ' + sequence;
    if (!kinds.length) return;
    for await (const r of this.db.table.listEntities<Stored>({
      queryOptions: { filter: this.kindFilter(kinds) + delta },
    }))
      this.rows.set(r.rowKey, r);
  }
  row(k: Kind, i: string) {
    if (typeof i !== 'string' || i.includes('!')) return;
    const row = this.rows.get(this.storageKey(k, i));
    return row && this.inGraph(k, row) ? row : undefined;
  }
  visible(k: Kind, i: string) {
    const row = this.row(k, i);
    return !!row && !row.inactive;
  }
  get<K extends Kind>(k: K, i: string): Records[K] | undefined {
    const r = this.row(k, i);
    if (!r || r.inactive) return;
    if (k !== 'source' && k !== 'entity' && k !== 'claim') return decode<K>(r);
    let value = this.decoded.get(r);
    if (!value) {
      value = decode<K>(r);
      this.decoded.set(r, value);
    }
    return value as Records[K];
  }
  count(k: Kind) {
    const prefix = k + '!';
    let count = 0;
    for (const row of this.rows.values())
      if (row.rowKey.startsWith(prefix) && !row.inactive && this.inGraph(k, row)) count++;
    return count;
  }
  all<K extends Kind>(k: K): Records[K][] {
    const result: Records[K][] = [];
    const prefix = k + '!';
    for (const r of this.rows.values())
      if (r.rowKey.startsWith(prefix) && !r.inactive && this.inGraph(k, r)) result.push(decode<K>(r));
    return result;
  }
  require(k: Kind, i: string) {
    check(this.visible(k, i), 'Missing ' + k);
  }
  // Private to the current lease. Only a heartbeat carries these over to a new work row.
  pendingFiles(workItemId: string): PendingArtifact[] {
    return JSON.parse(this.row('work', workItemId)?.pendingFiles ?? '[]');
  }
  // Keep a compact, immutable journal on the existing append-only audit row.
  // This consumes no extra EGT slot (a commit can already use all 100).
  // It is separate from audit.data and never carries audit or payload fields.
  private changeColumns() {
    if (!this.changes.size) return;
    const columns: Record<string, string | number> = { changeSequence: this.head.headSequence };
    const batch = [...this.baseline.values(), ...this.changes.values()];
    const data = gzipSync(JSON.stringify(batch)).toString('base64');
    // Large projections can move more facts than fit in a single Table string.
    for (let i = 0; i < data.length; i += 32000) columns['changes' + i / 32000] = data.slice(i, i + 32000);
    return columns;
  }

  async readChanges(after: number, kinds: RecordKind[]) {
    if (after >= this.head.headSequence || !kinds.length) return [];
    const baseline = new Map<string, ChangeItem>();
    for (const kind of kinds) {
      for (const row of this.rows.values())
        if (row.rowKey.startsWith(kind + '!') && this.inGraph(kind, row)) legacyChange(baseline, kind, row);
    }
    const changes: ChangeItem[] = [];
    const filter = "PartitionKey eq '" + this.pk + "' and RowKey ge 'audit!' and RowKey lt 'audit~'" +
      ' and changeSequence gt ' + after;
    for await (const row of this.db.table.listEntities<Record<string, string>>({ queryOptions: { filter } })) {
      let data = row.changes0!;
      for (let i = 1; row['changes' + i]; i++) data += row['changes' + i];
      const batch: ChangeItem[] = JSON.parse(gunzipSync(Buffer.from(data, 'base64')).toString());
      for (const item of batch) {
        // A concurrent first edit may have preserved a row we already read.
        const key = item.kind + ':' + item.id;
        if (baseline.get(key)?.sequence === item.sequence) baseline.delete(key);
        changes.push(item);
      }
    }
    return changes.concat([...baseline.values()]);
  }

  // Deferred projections change logically at commit, not during settlement.
  change(kind: RecordKind, value: ChangedRecord) {
    const name = kind === 'work' ? 'work_item' : kind;
    const generation = changeGeneration(name, value);
    if (generation && generation !== this.head.activeGenerationId) {
      value.updatedSequence = this.bump();
      return;
    }
    const old = this.row(kind, value.id);
    if (old) legacyChange(this.baseline, kind, old);
    recordChange(this.changes, this.bump(), this.now, name, value);
  }

  // Publish the newly visible rows without changing their physical ETags or commit baselines.
  publishGraph() {
    for (const kind of ['entity', 'claim', 'link', 'review', 'work'] as const) {
      const name = kind === 'work' ? 'work_item' : kind;
      for (const row of this.all(kind))
        if (changeGeneration(name, row) === this.generationId)
          recordChange(this.changes, this.bump(), this.now, name, row);
    }
  }

  put<K extends Kind>(
    k: K,
    i: string,
    value: Records[K],
    columns?: Pick<Stored, 'textHash' | 'textStage' | 'highestTextVersion' | 'inactive' | 'undoData' | 'undoHash' | 'descriptionFiles' | 'pendingFiles'>,
  ) {
    const rowKey = this.storageKey(k, i),
      old = this.rows.get(rowKey);
    if (k !== 'generation' && k !== 'head' && k !== 'audit' && k !== 'receipt' && k !== 'entityMerge')
      this.change(k, value as Records[RecordKind]);
    const data = JSON.stringify(value);
    check(data.length <= 32000, 'Table property exceeds 64 KiB. Reduce the item size.');
    const row = {
      partitionKey: this.pk,
      rowKey,
      data,
      sequence: this.head.headSequence,
      ...(k === 'work' && { undoData: old?.undoData, undoHash: old?.undoHash }),
      ...(k === 'source' && old?.highestTextVersion && { highestTextVersion: old.highestTextVersion }),
      ...(k === 'audit' && i === this.auditId && this.changeColumns()),
      // Preserve OCR and description references independently across source replacements.
      ...(k === 'source' && old?.textHash && { textHash: old.textHash, textStage: old.textStage }),
      ...(k === 'source' && old?.descriptionFiles && { descriptionFiles: old.descriptionFiles }),
      ...columns,
    };
    if (old) {
      check(k !== 'audit' && k !== 'receipt', 'Append-only row');
      this.tx.updateEntity(row, 'Replace', { etag: old.etag });
    } else this.tx.createEntity(row);
    this.rows.set(rowKey, { ...row, etag: old?.etag ?? '' });
  }
  descriptionFiles(s: SourceRecord): DescriptionFile[] {
    const data = this.row('source', s.id)?.descriptionFiles;
    if (!data) return [];
    const files: DescriptionFile[] = JSON.parse(data);
    const prefix = this.sourcePath(s) + 'descriptions/';
    for (const file of files)
      check(file.blobRef.startsWith(prefix) && /^[a-f0-9-]+\.txt$/.test(file.blobRef.slice(prefix.length)),
        'Invalid description reference');
    return files;
  }
  // The description manifest has its own Table property so history never
  // consumes the source JSON budget for OCR versions and page anchors.
  async putWorkerSource(s: SourceRecord, text?: { textHash: string; textStage: string }) {
    const { sourceDescriptions, ...source } = s;
    if (!sourceDescriptions?.length) return this.put('source', s.id, source, text);
    const files = this.descriptionFiles(s);
    // Only new descriptions (and any legacy inline history) are in the row.
    // Each attempt uses a fresh path. A losing EGT leaves only GC candidates.
    for (const { text: body, ...metadata } of sourceDescriptions) {
      const blobRef = this.sourcePath(s) + 'descriptions/' + id() + '.txt';
      if (!this.preview) await immutable(this.db.container, blobRef, Buffer.from(body), 'text/plain');
      files.push({ ...metadata, version: files.length + 1, blobRef, sha256: digest(body) });
    }
    const descriptionFiles = JSON.stringify(files);
    check(descriptionFiles.length <= 32000, 'Description metadata exceeds 64 KiB');
    this.put('source', s.id, source, { ...text, descriptionFiles });
  }
  async withDescriptions(s: SourceRecord): Promise<SourceRecord> {
    const files = this.descriptionFiles(s);
    if (!files.length) return s;
    const sourceDescriptions: SourceDescription[] = [];
    for (const { blobRef, sha256, ...metadata } of files) {
      const data = await this.db.container.getBlobClient(blobRef).downloadToBuffer();
      check(digest(data) === sha256, 'Description integrity failure');
      sourceDescriptions.push({ ...metadata, text: data.toString() });
    }
    return { ...s, sourceDescriptions };
  }
  async raw(s: SourceRecord, version = currentTextVersion(s) ?? 0) {
    this.require('source', s.id);
    let texts = this.texts.get(s);
    if (!texts) this.texts.set(s, texts = new Map());
    const cached = texts.get(version);
    if (cached !== undefined) return cached;
    const text = await this.indexContent(s, version);
    texts.set(version, text);
    return text;
  }
  /** Defaults to the current text. Undefined when the source has no such version. */
  async textAt(s: SourceRecord, version?: number) {
    if (version === undefined || version === currentTextVersion(s)) return this.raw(s);
    if (this.textVersions(s).some(v => v.version === version)) return this.raw(s, version);
  }
  /** The first cited version that holds the quote, or else the first one. */
  async citedText(
    s: SourceRecord, citation: { sourceId: string; quote?: string; textVersion?: number }, claim?: ClaimRecord,
  ) {
    const [first, ...others] = citedTextVersions(s, citation, claim);
    const text = await this.textAt(s, first);
    const holdsQuote = (t?: string) => t !== undefined && verifyQuoteInSource(t, citation.quote!).matched;
    if (!others.length || holdsQuote(text)) return text;
    for (const version of others) {
      const earlier = await this.textAt(s, version);
      if (holdsQuote(earlier)) return earlier;
    }
    return text;
  }
  textVersions(s: SourceRecord) {
    return textHistory(s, this.row('source', s.id)?.textHash ?? '');
  }
  async withPages(s: StoredSource, raw?: string): Promise<SourceRecord> {
    if (!s.pageRanges) return s;
    const { pageRanges, ...source } = s;
    const text = raw ?? (await this.raw(s));
    return {
      ...source,
      pages: pageRanges.map(([page, start, end, section]) => ({
        page,
        section,
        text: text.slice(start, end),
      })),
    };
  }
  async sourceView(s: StoredSource, raw?: string) {
    return this.withDescriptions(s.pageRanges ? await this.withPages(s, raw) : s);
  }
  async sourceViews(rows: StoredSource[], readSources: boolean) {
    if (!readSources) return rows.map(row => sourceSummary(withoutTextHistory(row)));
    const sources: SourceRecord[] = [];
    for (const row of rows) sources.push(await this.sourceView(row));
    return sources;
  }
  sourcePath(s: SourceRecord) {
    check(s.tenantId === this.tenantId && s.spaceId === this.spaceId, 'Invalid source');
    return this.prefix + 'sources/' + segment(s.id) + '/';
  }
  originalPath(s: SourceRecord) {
    const path = this.sourcePath(s) + (s.originalBlobRef ? 'original' : 'raw.txt');
    check(s.blobRef === path && (s.originalBlobRef ?? path) === path, 'Invalid source');
    return path;
  }
  async original(s: SourceRecord) {
    const data = await this.db.container.getBlobClient(this.originalPath(s)).downloadToBuffer();
    check(digest(data) === s.contentHash, 'Source integrity failure');
    return data;
  }
  async indexContent(s: SourceRecord, version = currentTextVersion(s)) {
    const base = this.sourcePath(s);
    if (!s.originalBlobRef && (!s.textBlobRef || s.textBlobRef === base + 'raw.txt'))
      return (await this.original(s)).toString();
    // Never decode a binary original as a passage while OCR is pending.
    if (!s.textBlobRef && s.extractionStatus !== 'ready') return '';
    const history = this.textVersions(s);
    const saved = history.find(v => v.version === version);
    check(saved?.blobRef === base + textVersionFile(saved?.version ?? 1), 'Invalid text reference');
    const current = saved === history.at(-1);
    check(!current || s.textBlobRef === saved.blobRef, 'Invalid text reference');
    const { textStage } = this.row('source', s.id)!;
    const blob = this.db.container.getBlobClient(saved.blobRef);
    let data: Buffer;
    try {
      data = await blob.downloadToBuffer();
    } catch (error) {
      if (status(error) !== 404 || !current || !textStage) throw error;
      // Readers can repair a crash between the winning OCR EGT and publication.
      data = await this.publishText(s, saved, textStage);
    }
    check(digest(data) === saved.sha256, 'Text integrity failure');
    return data.toString();
  }
  /** Only the current text can be repaired from staging, so finish that before a new version replaces it. */
  async publishCurrentText(s: SourceRecord) {
    const saved = this.textVersions(s).at(-1);
    const textStage = this.row('source', s.id)?.textStage;
    if (saved?.blobRef && textStage && !(await this.db.container.getBlobClient(saved.blobRef).exists()))
      await this.publishText(s, saved, textStage);
  }
  async publishText(s: SourceRecord, saved: SourceTextVersion, staged: string, artifact?: Buffer) {
    const prefix = this.prefix + 'staging/';
    check(
      staged.startsWith(prefix) &&
        segment(staged.slice(prefix.length)) &&
        saved.blobRef === this.sourcePath(s) + textVersionFile(saved.version),
      'Invalid staged text reference',
    );
    const bytes = artifact ?? (await this.db.container.getBlobClient(staged).downloadToBuffer());
    const result = JSON.parse(bytes.toString()).extractedText;
    check(result?.sourceId === s.id && typeof result.text === 'string', 'Invalid staged text');
    const data = Buffer.from(result.text);
    check(digest(data) === saved.sha256, 'Staged text integrity failure');
    if (!this.preview) await immutable(this.db.container, saved.blobRef, data, 'text/plain');
    return data;
  }
  bump() {
    if (this.sequence === undefined) {
      this.head.updatedAt = this.now;
      this.sequence = ++this.head.headSequence;
    }
    return this.sequence;
  }
  async replay<T>(
    action: AuditEntry['action'],
    k: string | undefined,
    input: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (k === undefined) return fn();
    check(k.trim() && k.length <= 512, 'Invalid idempotency key');
    const rk = hashInput([this.actor.principalId, this.actor.connectionId, action, k]);
    let r = await findRow(this.db.table, this.pk, key('receipt', rk));
    // Before action-scoped keys, the original audit recorded the receipt's action.
    // Honor those retries without letting an old key shadow unrelated operations.
    if (!r) {
      const legacyKey = hashInput([this.actor.principalId, this.actor.connectionId, k]);
      const legacy = await findRow(this.db.table, this.pk, key('receipt', legacyKey));
      if (legacy) {
        const { auditEntryId } = decode<'receipt'>(legacy).result as { auditEntryId: string };
        const audit = await findRow(this.db.table, this.pk, key('audit', auditEntryId));
        check(audit, 'Missing receipt audit');
        if (decode<'audit'>(audit).action === action) r = legacy;
      }
    }
    const hash = hashInput(input);
    if (r) {
      const saved = decode<'receipt'>(r);
      check(saved.hash === hash, 'Idempotency payload hash conflict');
      this.outcome = 'idempotent_replay';
      return { ...(saved.result as T), idempotentReplay: true };
    }
    const result = await fn();
    this.put('receipt', rk, { hash, result });
    return result;
  }
  async finish(
    action: AuditEntry['action'],
    why: string,
    { explicit, writeHead = false }: { explicit?: Partial<AuditEntry>; writeHead?: boolean } = {},
  ) {
    const audit: AuditEntry = {
      tenantId: this.tenantId,
      spaceId: this.spaceId,
      principalId: this.actor.principalId,
      connectionId: this.actor.connectionId,
      action,
      why,
      subjectIds: this.subjects,
      outcome: this.outcome,
      serverSeen: this.seen,
      agentClaimed: this.agent,
      ...explicit,
      id: this.auditId,
      sequence: this.head.headSequence,
      ts: explicit?.ts ?? this.now,
    };
    if (this.preview && !this.tx.actions.length) return audit;
    if (!writeHead && !this.tx.actions.length) {
      await this.db.table.createEntity({
        partitionKey: this.pk,
        rowKey: key('audit', audit.id),
        data: JSON.stringify(audit),
        sequence: audit.sequence,
      });
      return audit;
    }
    this.put('audit', audit.id, audit);
    await this.saveGenerations();
    const actions = this.tx.actions;
    // Reserve MIME headers per subrequest. Never split an atomic mutation.
    check(actions.length <= 100, 'EGT exceeds 100 entities. Reduce the batch.');
    check(
      Buffer.byteLength(JSON.stringify(actions)) + 4096 * actions.length < 4 * 1024 * 1024,
      'EGT exceeds 4 MiB. Reduce the batch.',
    );
    if (this.leaseDeadline) check(Date.parse(this.leaseDeadline) > this.clock(), 'Lease expired');
    if (!this.preview) await this.db.table.submitTransaction(actions);
    return audit;
  }
}
