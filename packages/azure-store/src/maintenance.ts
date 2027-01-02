import { AzureCliCredential, ManagedIdentityCredential, type TokenCredential } from '@azure/identity';
import { TableClient, type TransactionAction } from '@azure/data-tables';
import { ContainerClient } from '@azure/storage-blob';
import { AzureSpaceStore } from './azureSpaceStore.js';
import {
  check, decode, digest, findRow, id, immutable, mapBounded, partition, retry, segment, status, system, Tx,
  type Storage, type Stored, stageBlob, verifiedBlob, BlobIntegrityError,
} from './storage.js';
import { buildSnapshot, indexPath } from './sqliteSnapshot.js';
import { publish } from './queue.js';
import { loadKnowledge, settleReplacements } from './queueShared.js';
import { mergeSnapshotPath } from './entityMergeSettlement.js';

async function consistent(t: Tx) {
  const row = await findRow(t.db.table, t.pk, 'head!');
  const head = row && decode<'head'>(row);
  // If a projection clears at the same sequence, restart so a backup cannot
  // lose the marker for rows it read earlier.
  // Compare persisted revisions even when open() reserved a legacy baseline.
  if (!head || head.headSequence !== decode<'head'>(t.row('head', '')!).headSequence ||
      head.pendingCorrection?.sequence !== t.head.pendingCorrection?.sequence ||
      head.pendingUndo?.sequence !== t.head.pendingUndo?.sequence ||
      head.pendingEntityMerge?.sequence !== t.head.pendingEntityMerge?.sequence ||
      (head.pendingReadings?.length ?? 0) !== (t.head.pendingReadings?.length ?? 0))
    throw Object.assign(new Error('Space changed'), { statusCode: 412 });
}
function maintain<T>(
  store: AzureSpaceStore,
  tenant: string,
  space: string,
  operation: string,
  fn: (t: Tx) => Promise<T>,
) {
  return retry(async () => {
    const t = new Tx(store.db, tenant, space, system);
    check(await t.open(), 'Missing space');
    t.seen.operation = operation;
    const result = await fn(t);
    const writeHead = operation === 'Rebuild search index';
    await t.finish(writeHead ? 'index.rebuild' : 'kb.changes.read', operation, { writeHead });
    return result;
  });
}
export function rebuildSpaceIndex(store: AzureSpaceStore, tenantId: string, spaceId: string) {
  return maintain(store, tenantId, spaceId, 'Rebuild search index', async (t) => {
    await loadKnowledge(t, undefined, 'source', 'entity', 'claim', 'link');
    await consistent(t);
    return buildSnapshot(t);
  });
}
export function backupSpaceTablesToBlob(store: AzureSpaceStore, tenantId: string, spaceId: string) {
  return maintain(store, tenantId, spaceId, 'Back up table partition', async (t) => {
    const lines: string[] = [];
    for await (const row of t.db.table.listEntities({
      queryOptions: { filter: "PartitionKey eq '" + t.pk + "'" },
    }))
      lines.push(JSON.stringify(row));
    await consistent(t);
    const path = t.prefix + 'backups/' + t.now.replaceAll(':', '-') + '-' + id() + '.ndjson';
    await immutable(t.db.container, path, Buffer.from(lines.join('\n') + '\n'));
    return path;
  });
}
const accountName = /^[a-z0-9]{3,24}$/;
function blobContainer(account: string, credential: TokenCredential) {
  return new ContainerClient('https://' + account + '.blob.core.windows.net/vellum', credential);
}
/** The second storage account, or undefined when this deployment has none. */
export function backupStorage(env = process.env, credential?: TokenCredential) {
  const account = env.VELLUM_BACKUP_STORAGE_ACCOUNT;
  if (!account) return;
  check(accountName.test(account), 'Invalid backup storage account name');
  check(account !== env.VELLUM_STORAGE_ACCOUNT, 'The backup needs its own storage account');
  return blobContainer(account, credential ?? new ManagedIdentityCredential());
}
/** Clients for an operator signed in with the Azure CLI. The target account is the one restored into. */
export function restoreStorage(env = process.env) {
  const account = env.VELLUM_STORAGE_ACCOUNT ?? '';
  check(accountName.test(account), 'Invalid storage account name');
  const credential = new AzureCliCredential();
  const backupContainer = backupStorage(env, credential);
  check(backupContainer, 'VELLUM_BACKUP_STORAGE_ACCOUNT is required');
  const table = new TableClient('https://' + account + '.table.core.windows.net', 'vellumspace', credential);
  return { store: new AzureSpaceStore({ table, container: blobContainer(account, credential) }), backupContainer };
}

export type BackupFileProblem = { path: string; problem: 'missing' | 'hash mismatch' | 'backup copy differs' };
/** Names the affected files. Paths hold only tenant, space and record identifiers. */
export class BackupFileError extends Error {
  constructor(message: string, readonly files: BackupFileProblem[]) {
    super(message + ': ' + files.map(f => f.path + ' (' + f.problem + ')').join(', '));
  }
}
export type SpaceBackup = {
  path: string;
  /** False when no second storage account is configured and only the rows were backed up. */
  offsite: boolean;
  filesCopied: number;
  bytesCopied: number;
  filesSkipped: number;
  bytesSkipped: number;
  /** Published work results. Kept apart so the file counts describe sources only. */
  artifactsCopied: number;
  artifactBytesCopied: number;
};

type ExpectedFile = { path: string; hash: string; artifact?: boolean };
type StoredFile = { size: number; type: string; hash?: string };

const backupPrefix = (t: Tx) => t.prefix + 'backups/';
async function listFiles(container: ContainerClient, t: Tx) {
  const files = new Map<string, StoredFile>();
  for (const directory of ['sources/', 'artifacts/', 'entity-merges/', 'commit-history/']) {
    for await (const b of container.listBlobsFlat({ prefix: t.prefix + directory, includeMetadata: true }))
      files.set(b.name, {
        size: b.properties.contentLength ?? 0,
        type: b.properties.contentType || 'application/octet-stream',
        hash: b.metadata?.sha256,
      });
  }
  return files;
}
// Read a row backup as a transaction view without touching the live table.
function openRows(db: Storage, tenantId: string, spaceId: string, data: Buffer) {
  const t = new Tx(db, tenantId, spaceId, system);
  for (const line of data.toString().trimEnd().split('\n')) {
    const row = JSON.parse(line) as Stored & { partitionKey: string };
    check(row.partitionKey === t.pk && !t.rows.has(row.rowKey), 'Invalid backup row');
    t.rows.set(row.rowKey, row);
  }
  const head = t.rows.get('head!');
  check(head, 'Backup has no space record');
  t.head = decode<'head'>(head);
  check(t.head.tenantId === tenantId && t.head.spaceId === spaceId, 'Invalid head partition');
  return t;
}
function expectedFiles(t: Tx) {
  const files = new Map<string, ExpectedFile>();
  for (const s of t.all('source')) {
    files.set(s.blobRef, { path: s.blobRef, hash: s.contentHash });
    for (const { blobRef, contentHash } of s.artifacts ?? [])
      files.set(blobRef, { path: blobRef, hash: contentHash });
    for (const { blobRef, sha256 } of t.descriptionFiles(s))
      files.set(blobRef, { path: blobRef, hash: sha256 });
    // Early text sources point both references at the same original.
    if (s.textBlobRef && s.textBlobRef !== s.blobRef)
      files.set(s.textBlobRef, { path: s.textBlobRef, hash: t.row('source', s.id)?.textHash ?? '' });
    for (const { blobRef, sha256 } of t.textVersions(s))
      if (blobRef) files.set(blobRef, { path: blobRef, hash: sha256 });
  }
  for (const w of t.all('work')) {
    if (w.status === 'leased' && Date.parse(w.leaseExpiresAt!) > t.clock())
      for (const file of t.pendingFiles(w.id))
        files.set(file.blobRef, { path: file.blobRef, hash: file.contentHash });
    const { resultArtifactRef: path, artifactHash: hash } = w as typeof w & { artifactHash?: string };
    if (path && hash) files.set(path, { path, hash, artifact: true });
    const history = t.row('work', w.id)?.undoHash;
    if (history) {
      const path = t.prefix + 'commit-history/' + history;
      files.set(path, { path, hash: history, artifact: true });
    }
  }
  // A restore must support undo after switching back to any archived graph.
  for (const row of t.rows.values()) {
    if (!row.rowKey.startsWith('entityMerge!')) continue;
    const { snapshotHash: hash } = decode<'entityMerge'>(row);
    const path = mergeSnapshotPath(t, hash);
    files.set(path, { path, hash });
  }
  return [...files.values()];
}
// A commit can win its transaction and stop before publishing its files. Finish
// that now, as cleanup does, instead of reporting recoverable files as missing.
async function publishPending(t: Tx, present: Map<string, StoredFile>) {
  let pending = false;
  for (const w of t.all('work')) {
    if (!w.resultArtifactRef || present.has(w.resultArtifactRef)) continue;
    pending = true;
    try {
      await publish(t, w);
    } catch {
      // The file is still absent, so the caller reports it by name.
    }
  }
  return pending ? listFiles(t.db.container, t) : present;
}
/** Keep small objects on the single-PUT path. Stage larger originals block by
 * block and only publish after the source hash matches the table snapshot. */
async function copyFile(
  from: ContainerClient, to: ContainerClient, path: string, hash: string, file: StoredFile, verifyTarget = false,
) {
  if (file.size <= 10 * 1024 * 1024) {
    const data = await from.getBlobClient(path).downloadToBuffer();
    if (digest(data) !== hash) return false;
    await immutable(to, path, data, file.type);
    return !verifyTarget || digest(await to.getBlobClient(path).downloadToBuffer()) === hash;
  }
  const blob = stageBlob(to, path, file.type);
  try {
    for await (const chunk of verifiedBlob(from, path, hash, file.size)) await blob.write(chunk);
    try {
      await blob.commit(hash);
    } catch (error) {
      if (![409, 412].includes(status(error) ?? 0)) throw error;
      // A concurrent backup can win the conditional create. Check its bytes too.
      verifyTarget = true;
    }
    if (verifyTarget) {
      for await (const _ of verifiedBlob(to, path, hash, file.size)) { /* drain and verify */ }
    }
    return true;
  } catch (error) {
    if (error instanceof BlobIntegrityError) return false;
    throw error;
  } finally {
    blob.abort();
  }
}

/**
 * Back up a space's rows, then copy the rows and every file they reference to
 * the second storage account. Files never change, so only new ones are copied.
 * Needs permission to read and add there, never to overwrite or delete.
 */
export async function backupSpace(
  store: AzureSpaceStore, tenantId: string, spaceId: string, backupContainer?: ContainerClient,
): Promise<SpaceBackup> {
  const path = await backupSpaceTablesToBlob(store, tenantId, spaceId);
  const { container } = store.db;
  const rows = await container.getBlobClient(path).downloadToBuffer();
  const t = openRows(store.db, tenantId, spaceId, rows);
  const present = await publishPending(t, await listFiles(container, t));
  const saved = backupContainer && await listFiles(backupContainer, t);
  const problems: BackupFileProblem[] = [];
  const result: SpaceBackup = {
    path, offsite: !!backupContainer, filesCopied: 0, bytesCopied: 0, filesSkipped: 0, bytesSkipped: 0,
    artifactsCopied: 0, artifactBytesCopied: 0,
  };
  await mapBounded(expectedFiles(t), async ({ path, hash, artifact }) => {
    const file = present.get(path);
    if (!file) {
      problems.push({ path, problem: 'missing' });
      return;
    }
    if (!backupContainer) return;
    const copy = saved!.get(path);
    if (copy) {
      if (copy.hash !== hash || copy.size !== file.size) problems.push({ path, problem: 'backup copy differs' });
      else if (!artifact) {
        result.filesSkipped++;
        result.bytesSkipped += copy.size;
      }
      return;
    }
    if (!await copyFile(container, backupContainer, path, hash, file)) {
      problems.push({ path, problem: 'hash mismatch' });
      return;
    }
    if (artifact) {
      result.artifactsCopied++;
      result.artifactBytesCopied += file.size;
    } else {
      result.filesCopied++;
      result.bytesCopied += file.size;
    }
  }, 4);
  // Rows go last, after the files they reference. A damaged file must not stop
  // newer rows from leaving the primary account, so copy them before failing.
  if (backupContainer) await immutable(backupContainer, path, rows, 'application/x-ndjson');
  if (problems.length) throw new BackupFileError('Backup is incomplete', problems);
  return result;
}

/**
 * Restore a space into empty storage using only the backup container. The
 * space becomes visible once every file has been checked against its hash.
 */
export async function restoreSpaceFromBackup(
  store: AzureSpaceStore, backupContainer: ContainerClient, tenantId: string, spaceId: string, backupPath?: string,
) {
  const { table, container } = store.db;
  const prefix = backupPrefix(new Tx(store.db, tenantId, spaceId, system));
  let path = backupPath;
  if (!path) {
    // Names start with a UTC timestamp, so the last one is the newest.
    for await (const b of backupContainer.listBlobsFlat({ prefix })) if (!path || b.name > path) path = b.name;
  }
  check(path, 'No backup found for this space');
  check(path.startsWith(prefix), 'The backup belongs to another space');
  const t = openRows(store.db, tenantId, spaceId, await backupContainer.getBlobClient(path).downloadToBuffer());

  for await (const _ of table.listEntities({ queryOptions: { filter: "PartitionKey eq '" + t.pk + "'" } }))
    throw new Error('The target already holds rows for this space');
  for await (const _ of container.listBlobsFlat({ prefix: t.prefix }))
    throw new Error('The target already holds files for this space');

  const files = expectedFiles(t);
  const saved = await listFiles(backupContainer, t);
  const problems: BackupFileProblem[] = files.filter(f => !saved.has(f.path))
    .map(({ path }) => ({ path, problem: 'missing' }));
  if (problems.length) throw new BackupFileError('Backup is incomplete', problems);
  let filesRestored = 0, bytesRestored = 0;
  await mapBounded(files, async ({ path, hash, artifact }) => {
    const file = saved.get(path)!;
    if (!await copyFile(backupContainer, container, path, hash, file, true))
      problems.push({ path, problem: 'hash mismatch' });
    else if (!artifact) {
      filesRestored++;
      bytesRestored += file.size;
    }
  }, 4);
  if (problems.length) throw new BackupFileError('Restore stopped', problems);

  let batch: TransactionAction[] = [], bytes = 0;
  async function flush() {
    if (batch.length) await table.submitTransaction(batch);
    batch = [];
    bytes = 0;
  }
  for (const [rowKey, row] of t.rows) {
    if (rowKey === 'head!') continue;
    // The service assigns new values for these two.
    const { etag, timestamp, ...entity } = row as Stored & { partitionKey: string; timestamp?: string };
    const size = Buffer.byteLength(JSON.stringify(entity)) + 4096;
    if (batch.length === 100 || bytes + size > 3 * 1024 * 1024) await flush();
    batch.push(['create', entity]);
    bytes += size;
  }
  await flush();
  // The search snapshot is derived and not backed up. Drop the reference to it
  // so the rebuild below cannot mistake it for a current one.
  const { indexHash, ...head } = t.head;
  await table.createEntity({
    partitionKey: partition(tenantId, spaceId), rowKey: 'head!', data: JSON.stringify({ ...head, indexSequence: 0 }),
    sequence: t.head.headSequence,
  });
  const indexSequence = await rebuildSpaceIndex(store, tenantId, spaceId);
  return { path, rowsRestored: t.rows.size, filesRestored, bytesRestored, indexSequence };
}

export function gcOrphanBlobs(
  store: AzureSpaceStore,
  tenantId: string,
  spaceId: string,
  olderThanMs: number,
) {
  check(Number.isSafeInteger(olderThanMs) && olderThanMs >= 0, 'Invalid retention period');
  return retry(async () => {
    const t = new Tx(store.db, tenantId, spaceId, system);
    check(await t.open(), 'Missing space');
    const cutoff = t.clock() - olderThanMs;
    const candidates = new Map<string, string>();
    for await (const b of t.db.container.listBlobsFlat({ prefix: t.prefix })) {
      if (
        /^(sources\/[^/]+\/(?:raw\.txt|original|derived\/[^/]+|descriptions\/[^/]+\.txt|text(?:-v\d+)?\.txt)|artifacts\/[^/]+\.json|staging\/[^/]+|index\/library-\d+\.db)$/.test(
          b.name.slice(t.prefix.length),
        ) &&
        b.properties.lastModified.getTime() < cutoff
      )
        candidates.set(b.name, b.properties.etag);
    }
    await t.load('source', 'work');
    for (const s of t.all('source')) {
      candidates.delete(s.blobRef);
      if (s.originalBlobRef) candidates.delete(s.originalBlobRef);
      if (s.textBlobRef) candidates.delete(s.textBlobRef);
      for (const file of s.artifacts ?? []) candidates.delete(file.blobRef);
      for (const file of t.descriptionFiles(s)) candidates.delete(file.blobRef);
      // Citations can still refer to text that a newer version has replaced.
      for (const { blobRef } of t.textVersions(s)) if (blobRef) candidates.delete(blobRef);
    }
    for (const w of t.all('work')) {
      if (w.status === 'leased' && Date.parse(w.leaseExpiresAt!) > t.clock())
        for (const file of t.pendingFiles(w.id)) candidates.delete(file.blobRef);
      if (w.resultArtifactRef) {
        candidates.delete(w.resultArtifactRef);
        await publish(t, w);
      }
    }
    candidates.delete(indexPath(t, t.head.indexSequence));
    // A concurrent rebuild can reuse the current sequence's immutable path.
    candidates.delete(indexPath(t, t.head.headSequence));
    // Commit a head barrier after listing. Any writer which uploaded a
    // candidate but hasn't referenced it yet must now retry with a new ID.
    t.seen = { operation: 'gc', candidateCount: candidates.size };
    await t.finish('kb.changes.read', 'Repair artifacts and collect orphan blobs', { writeHead: true });
    let deleted = 0;
    await mapBounded([...candidates], async ([path, ifMatch]) => {
      try {
        const response = await t.db.container.getBlobClient(path).deleteIfExists({ conditions: { ifMatch } });
        if (response.succeeded) deleted++;
      } catch (e) {
        if (status(e) !== 412) throw e;
      }
    });
    return deleted;
  });
}

function bearerExpiry(data?: string) {
  try {
    const expiresAt = JSON.parse(data ?? 'null')?.expiresAt;
    return typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
  } catch {
    return NaN;
  }
}

// Keep the existing maintenance entry point for expiring authentication records.
export async function gcExpiredOAuthCodes(tokens: TableClient) {
  const now = Date.now();
  const deleteChunk = async (partitionKey: string, chunk: Array<{ rowKey: string; etag: string }>) => {
    await mapBounded(chunk, async ({ rowKey, etag }) => {
      try {
        await tokens.deleteEntity(partitionKey, rowKey, { etag });
      } catch (e) {
        // Another replica may have consumed or collected it since the scan.
        if (status(e) !== 404 && status(e) !== 412) throw e;
      }
    });
  };
  for (const partitionKey of ['code', 'refresh', 'refresh-revoked', 'session-revoked', 'pat']) {
    let batch: Array<{ rowKey: string; etag: string }> = [];
    for await (const row of tokens.listEntities<{ expires?: number; data?: string }>({
      queryOptions: { filter: "PartitionKey eq '" + partitionKey + "'" },
    })) {
      const expires = partitionKey === 'pat' ? bearerExpiry(row.data) : row.expires ?? NaN;
      if (!row.rowKey || !row.etag || !(expires <= now)) continue;
      batch.push({ rowKey: row.rowKey, etag: row.etag });
      if (batch.length >= 128) {
        await deleteChunk(partitionKey, batch);
        batch = [];
      }
    }
    if (batch.length) await deleteChunk(partitionKey, batch);
  }
}

type MaintenanceFailure = (
  | { step: 'authentication cleanup' | 'space discovery' }
  | { spaceId: string; step: 'fact settlement' | 'backup' | 'index rebuild' | 'orphan blob cleanup' }
) & {
  /** Every affected file is counted. Only the first 20 are listed, to bound the log entry. */
  fileCount?: number;
  files?: BackupFileProblem[];
};

export async function runTenantMaintenance(
  { store, tokens, tenantId, backupContainer }: {
    store: AzureSpaceStore; tokens: TableClient; tenantId: string; backupContainer?: ContainerClient;
  },
  orphanRetentionMs = 24 * 3600 * 1000,
) {
  const spaces: string[] = [];
  const failures: MaintenanceFailure[] = [];
  const backups: Array<{ spaceId: string } & Omit<SpaceBackup, 'path'>> = [];
  async function run(failure: MaintenanceFailure, operation: () => Promise<unknown>) {
    try {
      await operation();
    } catch (e) {
      // Storage errors can contain request details. Report only the affected operation, space and files.
      failures.push(e instanceof BackupFileError
        ? { ...failure, fileCount: e.files.length, files: e.files.slice(0, 20) } : failure);
    }
  }

  await run({ step: 'authentication cleanup' }, () => gcExpiredOAuthCodes(tokens));
  await run({ step: 'space discovery' }, async () => {
    const prefix = segment(tenantId) + '__';
    const heads = store.db.table.listEntities({
      queryOptions: {
        filter: "PartitionKey ge '" + prefix + "' and PartitionKey lt '" + prefix + "~' and RowKey eq 'head!'",
        select: ['PartitionKey'],
      },
    });
    for await (const head of heads) {
      // Identify spaces by partition key so a corrupt head payload cannot interrupt discovery.
      const spaceId = head.partitionKey!.slice(prefix.length);
      spaces.push(spaceId);
      await run({ spaceId, step: 'fact settlement' }, () => settleReplacements(store.db, tenantId, spaceId));
      await run({ spaceId, step: 'backup' }, async () => {
        const { path, ...counts } = await backupSpace(store, tenantId, spaceId, backupContainer);
        backups.push({ spaceId, ...counts });
      });
      await run({ spaceId, step: 'index rebuild' }, () => rebuildSpaceIndex(store, tenantId, spaceId));
      await run({ spaceId, step: 'orphan blob cleanup' }, () =>
        gcOrphanBlobs(store, tenantId, spaceId, orphanRetentionMs),
      );
    }
  });
  return { spaces, failures, backups };
}
