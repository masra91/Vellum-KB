import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SqliteFtsIndex, type SourceRecord, type CommitWorkResult, type CommitWorkInput,
  type EntityRecord, type ClaimRecord, type LinkRecord,
} from '@vellum/core';

type Row = { source: SourceRecord; text: string };
export interface SeedJob {
  sourceId: string;
  result: CommitWorkInput['result'];
  committed: CommitWorkResult;
}
const MiB = 1024 ** 2;

// Reconstruct index inputs exclusively from successful writes. No private access
// to live partitions or read-back through a privileged principal. The fixture
// commits only single-source jobs, all with the source's sensitivity.
function partitionInputs(rows: Row[], jobs: SeedJob[]) {
  const byId = new Map(rows.map(r => [r.source.id, r.source]));
  const partitions = new Map<string, Row[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.source.tenantId, row.source.spaceId]);
    if (!partitions.has(key)) partitions.set(key, []);
    partitions.get(key)!.push(row);
  }
  return [...partitions.values()].map(group => {
    const ids = new Set(group.map(r => r.source.id));
    const entities = new Map<string, EntityRecord>();
    const claims: ClaimRecord[] = [], links: LinkRecord[] = [];
    for (const { sourceId, result, committed } of jobs) {
      if (!ids.has(sourceId)) continue;
      const { tenantId, spaceId, createdAt, sensitivity, connectionId } = byId.get(sourceId)!;
      // Use a same-width source timestamp as a proxy for the commit timestamp.
      const base = { tenantId, spaceId, createdAt, reviewState: 'unreviewed' as const };
      result.entities?.forEach((entity, i) => {
        const id = committed.savedEntityIds[i]!;
        entities.set(id, { ...base, ...entity, id, sensitivity, updatedAt: createdAt, version: 1,
          summary: entity.summary ?? '', tags: entity.tags ?? [], aliases: entity.aliases ?? [] });
      });
      result.claims?.forEach((claim, i) => {
        claims.push({ ...base, ...claim, id: committed.savedClaimIds[i]!, sensitivity,
          updatedAt: createdAt, createdByConnection: connectionId, workItemId: committed.workItemId,
          derivedFrom: [sourceId], relatedEntityIds: claim.relatedEntityIds ?? [] });
      });
      result.links?.forEach((link, i) => links.push({ ...base, ...link, id: committed.savedLinkIds[i]! }));
    }
    return { ready: group.filter(r => r.source.extractionStatus !== 'needs_ocr'), entities, claims, links };
  });
}
type PartitionInputs = ReturnType<typeof partitionInputs>[number];

// Build-only measurement. No retrieval query runs against these databases.
export function measureIndex(rows: Row[], jobs: SeedJob[], directiveCalls: number) {
  const groups = partitionInputs(rows, jobs);
  const dir = mkdtempSync(join(tmpdir(), 'vellum-fts-'));
  try {
    let indexBytes = 0, rebuildMs = 0, indexedSources = 0;
    for (const [i, group] of groups.entries()) {
      const start = performance.now();
      const index = new SqliteFtsIndex();
      try {
        index.transaction(() => {
          for (const { source, text } of group.ready) index.upsertSource(source, text);
          for (const e of group.entities.values()) index.upsertEntity(e);
          for (const c of group.claims) index.upsertClaim(c, group.entities.get(c.subjectEntityId)!.name);
          for (const l of group.links) index.upsertLink(l);
        });
        rebuildMs += performance.now() - start;
        indexedSources += group.ready.length;
        const path = join(dir, i + '.sqlite');
        index.exportToFile(path); // SqliteFtsIndex.exportToFile runs VACUUM INTO
        indexBytes += statSync(path).size;
      } finally {
        index.close();
      }
    }
    const azure = modelAzure(rows, groups, jobs, directiveCalls, dir);
    return { indexedSources, indexBytes, partitions: groups.length, rebuildMs, azure };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

// Mirror the narrower docs schema in azure-store/src/sqliteSnapshot.ts.
// IDs retain core widths, so this is a proxy rather than an Azure artifact.
function snapshotProxy(group: PartitionInputs, path: string) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED,id UNINDEXED,title,body,metadata UNINDEXED,tokenize='porter unicode61')");
    const insert = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?)');
    for (const { source: s, text } of group.ready)
      insert.run('source', s.id, s.title, text, JSON.stringify({ sensitivity: s.sensitivity }));
    for (const e of group.entities.values())
      insert.run('entity', e.id, e.name, [e.summary, ...e.aliases, ...e.tags].join(' '),
        JSON.stringify({ sensitivity: e.sensitivity, sourceIds: e.derivedFrom, reviewState: e.reviewState, entityKind: e.kind }));
    for (const c of group.claims)
      insert.run('claim', c.id, c.statement, c.quotes.map(q => q.quote).join(' '),
        JSON.stringify({ sensitivity: c.sensitivity, sourceIds: c.derivedFrom, reviewState: c.reviewState }));
    db.prepare('VACUUM INTO ?').run(path);
    return statSync(path).size;
  } finally {
    db.close();
  }
}

function modelAzure(rows: Row[], groups: PartitionInputs[], jobs: SeedJob[], directiveCalls: number, dir: string) {
  const n = rows.length, work = jobs.length, partitions = groups.length;
  const snapshots = groups.map((g, i) => snapshotProxy(g, join(dir, 'proxy-' + i + '.sqlite')));
  const snapshotBytes = Math.max(...snapshots);
  const scans = rows.filter(r => r.source.extractionStatus === 'needs_ocr').length;
  const derived = rows.filter(r => r.source.mimeType && r.text).length;
  const disputes = jobs.reduce((n,j) => n + j.committed.raisedReviewIds.length, 0);
  // storage.ts Tx.finish writes audit + head with each mutation. No bulk import
  // exists in addSource. Count one EGT per operation, never divide imports by 100.
  const seedEgts = partitions + n + work * 3 + directiveCalls;
  const counts = {
    head: partitions, source: n, audit: seedEgts, work: work + scans, receipt: work, directive: disputes,
    review: disputes * 2, entity: groups.reduce((n,g) => n + g.entities.size, 0),
    claim: groups.reduce((n,g) => n + g.claims.length, 0), link: groups.reduce((n,g) => n + g.links.length, 0),
  };
  const tableRows = Object.values(counts).reduce((a,b) => a + b, 0);
  // Azure uses UUIDs, a /sources/{id}/raw.txt suffix and 400-char inline previews.
  let sourceBytes = 0, maxPropertyBytes = 0, indexInputBytes = 0;
  // Two copies per successful work result before staging GC (queue.ts publish).
  let blobBytes = jobs.reduce((n,j) => n + 2 * Buffer.byteLength(JSON.stringify(j.result)), 0);
  for (const { source, text } of rows) {
    const id = source.id.padEnd(36, '0');
    const base = [source.tenantId, source.spaceId, 'sources', id].join('/') + '/';
    const metadata = { ...source, id, blobRef: base + (source.mimeType ? 'original' : 'raw.txt'),
      originalBlobRef: source.mimeType ? base + 'original' : undefined,
      textBlobRef: source.mimeType && text ? base + 'text.txt' : undefined, preview: text.slice(0, 400) };
    const bytes = Buffer.byteLength(JSON.stringify(metadata), 'utf16le');
    maxPropertyBytes = Math.max(maxPropertyBytes, bytes);
    sourceBytes += bytes + 512;
    blobBytes += source.byteLength + (source.mimeType ? Buffer.byteLength(text) : 0);
    indexInputBytes += Buffer.byteLength(text);
  }
  // Explicit illustrative workload and unit budgets, not a region-specific price quote.
  const assumptions = {
    queries: 30_000, coldStarts: 30, rebuilds: 4, rttMs: 10, throughputMiBps: 25,
    usdPerGiB: 0.10, usdPer10kTable: 0.01, usdPer10kBlobRead: 0.01, usdPer10kBlobWrite: 0.10,
  };
  const a = assumptions;
  const tableBytes = sourceBytes + (tableRows - n + a.queries) * 2048;
  const retainedBlobBytes = blobBytes + a.rebuilds * snapshots.reduce((x,y) => x + y, 0);
  const pages = Math.ceil((n + counts.work + counts.entity + counts.claim) / 1000) + partitions - 1;
  const tableReads = seedEgts + work * (3 * pages + 2) + directiveCalls * pages;
  const monthly = {
    storage: (tableBytes + retainedBlobBytes) / (1024 * MiB) * a.usdPerGiB,
    seedEgt: seedEgts / 10000 * a.usdPer10kTable,
    // Head lookup, etag recheck and audit append for a fresh snapshot search.
    tableOther: (tableReads + 3 * a.queries + a.rebuilds * (3 * partitions + pages)) / 10000 * a.usdPer10kTable,
    blobRead: (a.rebuilds * (n - scans) + a.coldStarts + 4 * work) / 10000 * a.usdPer10kBlobRead,
    blobWrite: (n + derived + 2 * work + a.rebuilds * partitions) / 10000 * a.usdPer10kBlobWrite,
  };
  const snapshotDownloadMs = a.rttMs + snapshotBytes / MiB / a.throughputMiBps * 1000;
  return {
    assumptions, counts, tableRows, maxPropertyBytes, marginBytes: 65536 - maxPropertyBytes,
    guardMarginBytes: 64000 - maxPropertyBytes, tableBytes, blobBytes, snapshotBytes, seedEgts,
    snapshotDownloadMs, coldSearchIoMs: 3 * a.rttMs + snapshotDownloadMs,
    serialRebuildReadMs: (n - scans) * a.rttMs + indexInputBytes / MiB / a.throughputMiBps * 1000,
    monthly, monthlyUsd: Object.values(monthly).reduce((x,y) => x + y, 0),
  };
}
