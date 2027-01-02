import type { ChangedRecord, PendingArtifact } from '@vellum/core';
import { gzipSync, gunzipSync } from 'node:zlib';
import { TableTransaction } from '@azure/data-tables';
import {
  CHANGE_KINDS, changeGeneration, recordChange, generationList, initialGeneration, newUlid,
} from '@vellum/core';
import type { AuditEntry, ChangeItem, ConnectionScope, PrincipalContext } from '@vellum/core/contracts';
import { authorize } from './access.js';
import { check, partition, segment, validSegment, type Storage } from './storageShared.js';
import {
  key, decode, findRow, type Stored, type Kind, type Records, type RecordKind, type Actor,
} from './tableRecords.js';

function isGraphRow(kind: Kind) {
  return kind === 'entity' || kind === 'claim' || kind === 'link' || kind === 'entityMerge';
}

// Earlier installations only stored the latest row sequence. Keep that
// starting point when the first journaled edit replaces a legacy row.
function legacyChangeValue(batch: Map<string, ChangeItem>, kind: RecordKind, row: Stored, value: Records[RecordKind]) {
  if (value.updatedSequence !== undefined) return;
  const date = 'updatedAt' in value ? value.updatedAt : value.createdAt;
  recordChange(batch, Math.max(1, row.sequence), date, kind === 'work' ? 'work_item' : kind, value);
}

function legacyChange(batch: Map<string, ChangeItem>, kind: RecordKind, row: Stored) {
  legacyChangeValue(batch, kind, row, decode<RecordKind>(row));
}

// One partition snapshot, its pending table writes and the matching change journal.
export abstract class TableRows {
  readonly tx = new TableTransaction();
  private readonly changes = new Map<string, ChangeItem>();
  private readonly baseline = new Map<string, ChangeItem>();
  private sequence?: number;
  readonly rows = new Map<string, Stored>();
  // Row replacement invalidates the cache by identity. Work and review rows
  // are edited in-place by transaction handlers and must be decoded afresh.
  private readonly decoded = new WeakMap<Stored, Records[Kind]>();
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
    if (isGraphRow(kind)) {
      if (this.generationId !== initialGeneration) return key(kind, this.generationId + '!' + id);
    }
    return key(kind, id);
  }

  private reviewInGraph(review: Records['review']) {
    return !review.workItemId || !!review.answerSourceId ||
      (review.generationId ?? initialGeneration) === this.generationId;
  }

  private inGraph(kind: Kind, row: Stored) {
    if (isGraphRow(kind)) {
      const prefix = this.storageKey(kind, '');
      return row.rowKey.startsWith(prefix) && !row.rowKey.includes('!', prefix.length);
    }
    if (kind === 'review') return this.reviewInGraph(decode<'review'>(row));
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

  protected async saveGenerations() {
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
    const graph = isGraphRow(k);
    const prefix = graph ? this.storageKey(k, '') : k + '!';
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.inactive || !row.rowKey.startsWith(prefix)) continue;
      if (graph) {
        if (!row.rowKey.includes('!', prefix.length)) count++;
      } else if (k !== 'review' || this.reviewInGraph(decode<'review'>(row))) {
        count++;
      }
    }
    return count;
  }
  all<K extends Kind>(k: K): Records[K][] {
    const result: Records[K][] = [];
    const graph = isGraphRow(k);
    const prefix = graph ? this.storageKey(k, '') : k + '!';
    for (const r of this.rows.values()) {
      if (r.inactive || !r.rowKey.startsWith(prefix)) continue;
      if (graph) {
        if (!r.rowKey.includes('!', prefix.length)) result.push(decode<K>(r));
      } else if (k === 'review') {
        const review = decode<'review'>(r);
        if (this.reviewInGraph(review)) result.push(review as Records[K]);
      } else {
        result.push(decode<K>(r));
      }
    }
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
    const wanted = new Set<string>(kinds);
    for (const row of this.rows.values()) {
      const bang = row.rowKey.indexOf('!');
      if (bang <= 0) continue;
      const kind = row.rowKey.slice(0, bang) as RecordKind;
      if (!wanted.has(kind)) continue;
      if (kind === 'review') {
        const review = decode<'review'>(row);
        if (this.reviewInGraph(review)) legacyChangeValue(baseline, kind, row, review);
      } else if (this.inGraph(kind, row)) {
        legacyChange(baseline, kind, row);
      }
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
  bump() {
    if (this.sequence === undefined) {
      this.head.updatedAt = this.now;
      this.sequence = ++this.head.headSequence;
    }
    return this.sequence;
  }
}
