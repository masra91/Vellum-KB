import type { TableClient } from '@azure/data-tables';
import type { AzureSpaceStore } from './azureSpaceStore.js';
import { check, decode, findRow, id, immutable, retry, segment, status, system, Tx } from './storage.js';
import { buildSnapshot, indexPath } from './sqliteSnapshot.js';
import { publish } from './queue.js';

async function consistent(t: Tx) {
  const row = await findRow(t.db.table, t.pk, 'head!');
  if (!row || decode<'head'>(row).headSequence !== t.head.headSequence)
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
    t.level = 'embargoed';
    const result = await fn(t);
    const writeHead = operation === 'Rebuild search index';
    await t.finish(writeHead ? 'index.rebuild' : 'kb.changes.read', operation, { writeHead });
    return result;
  });
}
export function rebuildSpaceIndex(store: AzureSpaceStore, tenantId: string, spaceId: string) {
  return maintain(store, tenantId, spaceId, 'Rebuild search index', async (t) => {
    await t.load('source', 'entity', 'claim', 'link');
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
        /^(sources\/[^/]+\/(?:raw\.txt|original|text\.txt)|artifacts\/[^/]+\.json|staging\/[^/]+|index\/library-\d+\.db)$/.test(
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
    }
    for (const w of t.all('work'))
      if (w.resultArtifactRef) {
        candidates.delete(w.resultArtifactRef);
        await publish(t, w);
      }
    candidates.delete(indexPath(t, t.head.indexSequence));
    // A concurrent rebuild can reuse the current sequence's immutable path.
    candidates.delete(indexPath(t, t.head.headSequence));
    // Commit a head barrier after listing. Any writer which uploaded a
    // candidate but hasn't referenced it yet must now retry with a new ID.
    t.level = 'embargoed';
    t.seen = { operation: 'gc', candidateCount: candidates.size };
    await t.finish('kb.changes.read', 'Repair artifacts and collect orphan blobs', { writeHead: true });
    let deleted = 0;
    for (const [path, ifMatch] of candidates) {
      try {
        const response = await t.db.container.getBlobClient(path).deleteIfExists({ conditions: { ifMatch } });
        if (response.succeeded) deleted++;
      } catch (e) {
        if (status(e) !== 412) throw e;
      }
    }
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
  for (const partitionKey of ['code', 'refresh', 'refresh-revoked', 'session-revoked', 'pat']) {
    for await (const row of tokens.listEntities<{ expires?: number; data?: string }>({
      queryOptions: { filter: "PartitionKey eq '" + partitionKey + "'" },
    })) {
      const expires = partitionKey === 'pat' ? bearerExpiry(row.data) : row.expires ?? NaN;
      if (!row.rowKey || !row.etag || !(expires <= now)) continue;
      try {
        await tokens.deleteEntity(partitionKey, row.rowKey, { etag: row.etag });
      } catch (e) {
        // Another replica may have consumed or collected it since the scan.
        if (status(e) !== 404 && status(e) !== 412) throw e;
      }
    }
  }
}

type MaintenanceFailure =
  | { step: 'authentication cleanup' | 'space discovery' }
  | { spaceId: string; step: 'backup' | 'index rebuild' | 'orphan blob cleanup' };

export async function runTenantMaintenance(
  { store, tokens, tenantId }: { store: AzureSpaceStore; tokens: TableClient; tenantId: string },
  orphanRetentionMs = 24 * 3600 * 1000,
) {
  const spaces: string[] = [];
  const failures: MaintenanceFailure[] = [];
  async function run(failure: MaintenanceFailure, operation: () => Promise<unknown>) {
    try {
      await operation();
    } catch {
      // Storage errors can contain request details. Report only the affected operation and space.
      failures.push(failure);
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
      await run({ spaceId, step: 'backup' }, () => backupSpaceTablesToBlob(store, tenantId, spaceId));
      await run({ spaceId, step: 'index rebuild' }, () => rebuildSpaceIndex(store, tenantId, spaceId));
      await run({ spaceId, step: 'orphan blob cleanup' }, () =>
        gcOrphanBlobs(store, tenantId, spaceId, orphanRetentionMs),
      );
    }
  });
  return { spaces, failures };
}
