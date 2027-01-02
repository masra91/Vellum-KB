import {
  citedTextVersions, currentTextVersion, matchesReceipt, receiptHash, sanitizeAuditEntry, sourceSummary, textHistory,
  textVersionFile, verifyQuoteInSource, withoutTextHistory,
} from '@vellum/core';
import type {
  AuditEntry, ClaimRecord, SourceDescription, SourceRecord, SourceTextVersion,
} from '@vellum/core/contracts';
import { check, createLimiter, digest, hashInput, id, mapBounded, segment, status } from './storageShared.js';
import { key, decode, findRow, type StoredSource } from './tableRecords.js';
import { immutable } from './fileBlobs.js';
import { TableRows } from './tableRows.js';

export { members } from './access.js';
export {
  BLOB_READ_CONCURRENCY, createLimiter, id, digest, fileDigest, hashInput, check, mapBounded, segment, partition,
  status, isMissingEntity, retry, type Storage,
} from './storageShared.js';
export { BlobIntegrityError, stageBlob, verifiedBlob, immutable } from './fileBlobs.js';
export { compactPages, system, decode, findRow, publicSpace, type Stored, type Actor } from './tableRecords.js';

type DescriptionFile = Omit<SourceDescription, 'text'> & { blobRef: string; sha256: string };

// Mutations conditionally replace the head. Read-only operations verify their
// snapshot and append an audit without invalidating other readers' snapshots.
export class Tx extends TableRows {
  // Only verified immutable content, per transaction and source object. A replacement
  // row decodes to a different object. Snapshot builds still stream via indexContent.
  private readonly texts = new WeakMap<SourceRecord, Map<number, Promise<string>>>();
  // Cap total leaf blob downloads per transaction so nested mapBounded calls never fan out past BLOB_READ_CONCURRENCY.
  private readonly blobLimit = createLimiter();
  private downloadBlob(blobRef: string) {
    return this.blobLimit(() => this.db.container.getBlobClient(blobRef).downloadToBuffer());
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
    const existing = this.descriptionFiles(s);
    // Only new descriptions (and any legacy inline history) are in the row.
    // Each attempt uses a fresh path. A losing EGT leaves only GC candidates.
    const prefix = this.sourcePath(s) + 'descriptions/';
    const prepared = sourceDescriptions.map(({ text: body, ...metadata }, index) => ({
      body,
      file: { ...metadata, version: existing.length + index + 1, blobRef: prefix + id() + '.txt', sha256: digest(body) },
    }));
    const descriptionFiles = JSON.stringify([...existing, ...prepared.map(({ file }) => file)]);
    check(descriptionFiles.length <= 32000, 'Description metadata exceeds 64 KiB');
    if (!this.preview) {
      await mapBounded(prepared, ({ body, file }) =>
        immutable(this.db.container, file.blobRef, Buffer.from(body), 'text/plain'));
    }
    this.put('source', s.id, source, { ...text, descriptionFiles });
  }
  async withDescriptions(s: SourceRecord): Promise<SourceRecord> {
    const files = this.descriptionFiles(s);
    if (!files.length) return s;
    const sourceDescriptions = await mapBounded(files, async ({ blobRef, sha256, ...metadata }): Promise<SourceDescription> => {
      const data = await this.downloadBlob(blobRef);
      check(digest(data) === sha256, 'Description integrity failure');
      return { ...metadata, text: data.toString() };
    });
    return { ...s, sourceDescriptions };
  }
  async raw(s: SourceRecord, version = currentTextVersion(s) ?? 0) {
    this.require('source', s.id);
    let texts = this.texts.get(s);
    if (!texts) this.texts.set(s, texts = new Map());
    const cached = texts.get(version);
    if (cached !== undefined) return cached;
    // Coalesce concurrent downloads for the same (source, version) and evict on failure so retries work.
    const pending = this.indexContent(s, version).catch((error) => {
      if (texts!.get(version) === pending) texts!.delete(version);
      throw error;
    });
    texts.set(version, pending);
    return pending;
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
    if (!s.pageRanges) return this.withDescriptions(s);
    if (!this.descriptionFiles(s).length) return this.withPages(s, raw);
    const [paged, described] = await Promise.all([this.withPages(s, raw), this.withDescriptions(s)]);
    return { ...paged, sourceDescriptions: described.sourceDescriptions };
  }
  async sourceViews(rows: StoredSource[], readSources: boolean) {
    if (!readSources) return rows.map(row => sourceSummary(withoutTextHistory(row)));
    return mapBounded(rows, row => this.sourceView(row));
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
    const data = await this.downloadBlob(this.originalPath(s));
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
    let data: Buffer;
    try {
      data = await this.downloadBlob(saved.blobRef);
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
    const bytes = artifact ?? (await this.downloadBlob(staged));
    const result = JSON.parse(bytes.toString()).extractedText;
    check(result?.sourceId === s.id && typeof result.text === 'string', 'Invalid staged text');
    const data = Buffer.from(result.text);
    check(digest(data) === saved.sha256, 'Staged text integrity failure');
    if (!this.preview) await immutable(this.db.container, saved.blobRef, data, 'text/plain');
    return data;
  }

  async replay<T>(
    action: AuditEntry['action'],
    k: string | undefined,
    input: object,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (k === undefined) return fn();
    check(k.trim() && k.length <= 512, 'Invalid idempotency key');
    const rk = hashInput([this.actor.principalId, this.actor.connectionId, action, k]);
    const legacyKey = hashInput([this.actor.principalId, this.actor.connectionId, k]);
    const [primary, legacy] = await Promise.all([
      findRow(this.db.table, this.pk, key('receipt', rk)),
      findRow(this.db.table, this.pk, key('receipt', legacyKey)),
    ]);
    let r = primary;
    // Before action-scoped keys, the original audit recorded the receipt's action.
    // Honor those retries without letting an old key shadow unrelated operations.
    if (!r && legacy) {
      const { auditEntryId } = decode<'receipt'>(legacy).result as { auditEntryId: string };
      const audit = await findRow(this.db.table, this.pk, key('audit', auditEntryId));
      check(audit, 'Missing receipt audit');
      if (decode<'audit'>(audit).action === action) r = legacy;
    }
    if (r) {
      const saved = decode<'receipt'>(r);
      check(matchesReceipt(saved.hash, input), 'Idempotency payload hash conflict');
      this.outcome = 'idempotent_replay';
      return { ...(saved.result as T), idempotentReplay: true };
    }
    const result = await fn();
    this.put('receipt', rk, { hash: receiptHash(input), result });
    return result;
  }
  async finish(
    action: AuditEntry['action'],
    why: string,
    { explicit, writeHead = false }: { explicit?: Partial<AuditEntry>; writeHead?: boolean } = {},
  ) {
    const audit: AuditEntry = sanitizeAuditEntry({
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
    });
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
