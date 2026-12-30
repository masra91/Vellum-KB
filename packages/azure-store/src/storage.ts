import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { TableTransaction, type TableClient } from '@azure/data-tables';
import {
  hasScope, isSensitivityLabel as validLabel, newUlid, payloadSha256 as hashInput,
  restrictiveness as rank, sanitizeWorkItem, sourceSummary,
} from '@vellum/core';
import type { ContainerClient } from '@azure/storage-blob';
import type {
  AuditEntry,
  ClaimRecord,
  ConnectionScope,
  DirectiveRecord,
  EntityRecord,
  LinkRecord,
  PrincipalContext,
  ReviewRecord,
  SensitivityLabel,
  SourceRecord,
  SpaceRecord,
  WorkItem,
} from '@vellum/core/contracts';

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
export { hashInput, rank, validLabel };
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
export function highest(...labels: SensitivityLabel[]) {
  return labels.reduce((a, b) => (rank(b) > rank(a) || b === 'embargoed' ? b : a), 'shareable');
}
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
export function compactPages(source: SourceRecord, text: string): StoredSource {
  if (!source.pages) return source;
  let end = 0, characters = 0;
  const pageRanges: NonNullable<StoredSource['pageRanges']> = [];
  for (const { page, text: part, section } of source.pages) {
    const start = text.indexOf(part, end);
    check(start >= 0, 'Page text does not match extracted text');
    end = start + part.length;
    characters += part.length;
    pageRanges.push(section === undefined ? [page, start, end] : [page, start, end, section]);
  }
  if (characters < 24000 && JSON.stringify(source.pages).length < 24000) return source;
  return { ...source, pages: undefined, pageRanges };
}
type Records = {
  source: StoredSource;
  entity: EntityRecord;
  claim: ClaimRecord;
  link: LinkRecord;
  review: ReviewRecord;
  directive: DirectiveRecord;
  work: WorkItem;
  audit: AuditEntry;
  receipt: { hash: string; result: unknown };
  head: SpaceRecord & { auditSequence?: number; indexHash?: string };
};
type Kind = keyof Records;
export type Stored = {
  data: string;
  sequence: number;
  sensitivity: SensitivityLabel;
  etag: string;
  rowKey: string;
  textHash?: string;
  textStage?: string;
};
export type Actor = { principalId: string; connectionId: string };
export const system = { principalId: 'system', connectionId: 'maintenance' };
export function decode<K extends Kind>(row: Stored): Records[K] {
  const value = JSON.parse(row.data);
  // Older audit JSON used a separate counter (or a wall clock for denials).
  // The table column has always held the partition's actual head sequence.
  if (row.rowKey.startsWith('audit!')) value.sequence = row.sequence;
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
export function members(p: PrincipalContext, space: SpaceRecord) {
  if (
    space.tenantId !== p.tenantId ||
    !(p.allowedSpaces.includes(space.spaceId) || p.allowedSpaces.includes('*'))
  )
    return;
  const member = space.members.find((m) => m.principalId === p.principalId);
  if (
    member &&
    (!p.allowedSpaces.includes('*') || member.role === 'owner') &&
    validLabel(member.maxSensitivity) &&
    validLabel(p.maxSensitivity)
  )
    return member;
}
export function publicSpace(h: Records['head']): SpaceRecord {
  const { auditSequence, indexHash, ...space } = h;
  return space;
}

// Mutations conditionally replace the head. Read-only operations verify their
// snapshot and append an audit without invalidating other readers' snapshots.
export class Tx {
  readonly tx = new TableTransaction();
  readonly rows = new Map<string, Stored>();
  // Row replacement invalidates the cache by identity. Work and review rows
  // are edited in-place by transaction handlers and must be decoded afresh.
  private readonly decoded = new WeakMap<Stored, Records[Kind]>();
  // Only verified immutable content, per transaction and source object. A replacement
  // row decodes to a different object. Snapshot builds still stream via indexContent.
  private readonly texts = new WeakMap<SourceRecord, string>();
  readonly pk: string;
  readonly prefix: string;
  readonly auditId = newUlid();
  readonly now: string;
  readonly clock: () => number;
  head!: Records['head'];
  ceiling = 3;
  level: SensitivityLabel = 'shareable';
  outcome: AuditEntry['outcome'] = 'ok';
  subjects: AuditEntry['subjectIds'] = {};
  seen: Record<string, unknown> = {};
  agent: AuditEntry['agentClaimed'] = {};
  leaseDeadline?: string;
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
  async open() {
    const row = await findRow(this.db.table, this.pk, 'head!');
    if (!row) return false;
    this.rows.set(row.rowKey, row);
    this.head = decode<'head'>(row);
    check(this.head.tenantId === this.tenantId && this.head.spaceId === this.spaceId, 'Invalid head partition');
    return true;
  }
  authorize(p: PrincipalContext, scope: ConnectionScope) {
    const m = members(p, this.head);
    check(
      m &&
        (hasScope(p, scope) ||
          (scope === 'queue_read' && p.scopes.includes('queue_work'))),
      'Access denied',
    );
    const grants = {
      reader: ['read', 'read_sources', 'queue_read'],
      editor: ['read', 'read_sources', 'queue_read', 'suggest', 'add_source'],
      worker: ['read', 'read_sources', 'queue_read', 'queue_work'],
      owner: null,
    };
    check(
      Object.hasOwn(grants, m.role) && (m.role === 'owner' || grants[m.role]?.includes(scope)),
      'Access denied',
    );
    this.ceiling = Math.min(rank(m.maxSensitivity), rank(p.maxSensitivity));
  }
  async load(...kinds: Kind[]) {
    return this.loadSince(undefined, ...kinds);
  }
  async loadPoint(kind: 'source' | 'claim' | 'entity' | 'work', id: string) {
    // Out-of-domain IDs cannot be stored. Match the old scan's missing result.
    if (!validSegment(id)) return;
    const row = await findRow(this.db.table, this.pk, key(kind, id));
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
    if (!source && this.row('source', sourceId)) this.outcome = 'withheld_by_sensitivity';
    return source;
  }
  visibleSource(sourceId: string) {
    const source = this.get('source', sourceId);
    if (
      source &&
      source.id === sourceId &&
      source.tenantId === this.tenantId &&
      source.spaceId === this.spaceId &&
      validLabel(source.sensitivity) &&
      source.sensitivity === this.row('source', sourceId)?.sensitivity
    )
      return source;
  }
  async loadSince(sequence: number | undefined, ...kinds: Kind[]) {
    if (sequence !== undefined && sequence === this.head.headSequence) return;
    const delta = sequence === undefined ? '' : ' and sequence gt ' + sequence;
    if (!kinds.length) return;
    const ranges = kinds.map((k) => "(RowKey ge '" + k + "!' and RowKey lt '" + k + "~')").join(' or ');
    for await (const r of this.db.table.listEntities<Stored>({
      queryOptions: { filter: "PartitionKey eq '" + this.pk + "' and (" + ranges + ')' + delta },
    }))
      this.rows.set(r.rowKey, r);
  }
  row(k: Kind, i: string) {
    return this.rows.get(key(k, i));
  }
  visible(k: Kind, i: string) {
    const r = this.row(k, i);
    return !!r && rank(r.sensitivity) <= this.ceiling;
  }
  get<K extends Kind>(k: K, i: string): Records[K] | undefined {
    const r = this.row(k, i);
    if (!r || rank(r.sensitivity) > this.ceiling) return;
    if (k !== 'source' && k !== 'entity' && k !== 'claim') return decode<K>(r);
    let value = this.decoded.get(r);
    if (!value) {
      value = decode<K>(r);
      this.decoded.set(r, value);
    }
    return value as Records[K];
  }
  count(k: Kind, unfiltered = false) {
    const prefix = k + '!';
    let count = 0;
    for (const row of this.rows.values())
      if (row.rowKey.startsWith(prefix) && (unfiltered || rank(row.sensitivity) <= this.ceiling)) count++;
    return count;
  }
  all<K extends Kind>(k: K, unfiltered = false): Records[K][] {
    const result: Records[K][] = [];
    const prefix = k + '!';
    for (const r of this.rows.values())
      if (r.rowKey.startsWith(prefix) && (unfiltered || rank(r.sensitivity) <= this.ceiling))
        result.push(decode<K>(r));
    return result;
  }
  require(k: Kind, i: string) {
    check(this.visible(k, i), 'Missing or restricted ' + k);
    this.level = highest(this.level, this.row(k, i)!.sensitivity);
  }
  put<K extends Kind>(
    k: K,
    i: string,
    value: Records[K],
    sensitivity = this.level,
    text?: { textHash: string; textStage?: string },
  ) {
    const rowKey = key(k, i),
      old = this.rows.get(rowKey);
    const data = JSON.stringify(value);
    check(data.length <= 32000, 'Table property exceeds 64 KiB. Reduce the item size.');
    const row = {
      partitionKey: this.pk,
      rowKey,
      data,
      sequence: this.head.headSequence,
      sensitivity,
      ...(k === 'source' && old?.textHash ? { textHash: old.textHash, textStage: old.textStage } : text),
    };
    if (old) {
      check(k !== 'audit' && k !== 'receipt', 'Append-only row');
      this.tx.updateEntity(row, 'Replace', { etag: old.etag });
    } else this.tx.createEntity(row);
    this.rows.set(rowKey, { ...row, etag: old?.etag ?? '' });
    this.level = highest(this.level, sensitivity);
  }
  async raw(s: SourceRecord) {
    this.require('source', s.id);
    const cached = this.texts.get(s);
    if (cached !== undefined) return cached;
    const text = await this.indexContent(s);
    this.texts.set(s, text);
    return text;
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
  async sourceViews(rows: StoredSource[], readSources: boolean) {
    if (!readSources) return rows.map(row => sourceSummary(row));
    const sources: SourceRecord[] = [];
    for (const row of rows) sources.push(row.pageRanges ? await this.withPages(row) : row);
    return sources;
  }
  sourcePath(s: SourceRecord) {
    check(s.tenantId === this.tenantId && s.spaceId === this.spaceId, 'Invalid source');
    return this.prefix + 'sources/' + segment(s.id) + '/';
  }
  async original(s: SourceRecord) {
    const path = this.sourcePath(s) + (s.originalBlobRef ? 'original' : 'raw.txt');
    check(s.blobRef === path && (s.originalBlobRef ?? path) === path, 'Invalid source');
    const data = await this.db.container.getBlobClient(path).downloadToBuffer();
    check(digest(data) === s.contentHash, 'Source integrity failure');
    return data;
  }
  async indexContent(s: SourceRecord) {
    const base = this.sourcePath(s);
    if (!s.originalBlobRef && (!s.textBlobRef || s.textBlobRef === base + 'raw.txt'))
      return (await this.original(s)).toString();
    // Never decode a binary original as a passage while OCR is pending.
    if (!s.textBlobRef && s.extractionStatus !== 'ready') return '';
    check(s.textBlobRef === base + 'text.txt', 'Invalid text reference');
    const row = this.row('source', s.id)!;
    const blob = this.db.container.getBlobClient(s.textBlobRef);
    let data: Buffer;
    try {
      data = await blob.downloadToBuffer();
    } catch (error) {
      if (status(error) !== 404 || !row.textStage) throw error;
      // Readers can repair a crash between the winning OCR EGT and publication.
      data = await this.publishText(s, row.textStage);
    }
    check(digest(data) === row.textHash, 'Text integrity failure');
    return data.toString();
  }
  async publishText(s: SourceRecord, staged: string, artifact?: Buffer) {
    const prefix = this.prefix + 'staging/';
    check(
      staged.startsWith(prefix) &&
        segment(staged.slice(prefix.length)) &&
        s.textBlobRef === this.sourcePath(s) + 'text.txt',
      'Invalid staged text reference',
    );
    const bytes = artifact ?? (await this.db.container.getBlobClient(staged).downloadToBuffer());
    const result = JSON.parse(bytes.toString()).extractedText;
    check(result?.sourceId === s.id && typeof result.text === 'string', 'Invalid staged text');
    const data = Buffer.from(result.text);
    check(digest(data) === this.row('source', s.id)?.textHash, 'Staged text integrity failure');
    await immutable(this.db.container, s.textBlobRef, data, 'text/plain');
    return data;
  }
  bump() {
    this.head.updatedAt = this.now;
    return ++this.head.headSequence;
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
      check(rank(r.sensitivity) <= this.ceiling, 'Access denied');
      const saved = decode<'receipt'>(r);
      check(saved.hash === hash, 'Idempotency payload hash conflict');
      this.outcome = 'idempotent_replay';
      this.level = r.sensitivity;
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
    if (!writeHead && !this.tx.actions.length) {
      await this.db.table.createEntity({
        partitionKey: this.pk,
        rowKey: key('audit', audit.id),
        data: JSON.stringify(audit),
        sequence: audit.sequence,
        sensitivity: this.level,
      });
      return audit;
    }
    this.put('audit', audit.id, audit);
    this.put('head', '', this.head, 'shareable');
    const actions = this.tx.actions;
    // Reserve MIME headers per subrequest. Never split an atomic mutation.
    check(actions.length <= 100, 'EGT exceeds 100 entities. Reduce the batch.');
    check(
      Buffer.byteLength(JSON.stringify(actions)) + 4096 * actions.length < 4 * 1024 * 1024,
      'EGT exceeds 4 MiB. Reduce the batch.',
    );
    if (this.leaseDeadline) check(Date.parse(this.leaseDeadline) > this.clock(), 'Lease expired');
    await this.db.table.submitTransaction(actions);
    return audit;
  }
}
