import type { TableClient } from '@azure/data-tables';
import {
  ConnectionError, connectionAudit, connectionReason, isConnectionActive, newConnectionRecord, normalizeSpacePermissions,
  ownsConnection, updatedConnection, withoutLegacyLabels,
} from '@vellum/core';
import type {
  CreateConnectionInput, McpConnectionRecord, PrincipalContext, SpaceStore, UpdateConnectionGrantsInput,
} from '@vellum/core/contracts';
import { check, isMissingEntity, retry, status } from '../storage.js';

const partitionKey = 'conn';
const touchInterval = 60_000;
type Owner = Pick<PrincipalContext, 'tenantId' | 'principalId'>;
type Actor = Owner & Pick<PrincipalContext, 'connectionId'>;
// lastUsedAt has its own column. Request traffic merges only that column, so it can never
// overwrite a concurrent permission change or revocation held in `data`.
type Row = { data: string; lastUsedAt?: string };

const encode = (record: McpConnectionRecord) => {
  const { lastUsedAt, ...rest } = record;
  const data = JSON.stringify(rest);
  if (data.length > 32000) throw new ConnectionError(400, 'Invalid space permissions: too many spaces');
  return { partitionKey, rowKey: record.connectionId, data, ...(lastUsedAt && { lastUsedAt }) };
};
function decode({ data, lastUsedAt }: Row, connectionId: string): McpConnectionRecord {
  const record = withoutLegacyLabels(JSON.parse(data) as McpConnectionRecord);
  check(record.connectionId === connectionId, 'Invalid connection record');
  return {
    ...record, spacePermissions: normalizeSpacePermissions(record.spacePermissions), ...(lastUsedAt && { lastUsedAt }),
  };
}

/** Connections in the credentials table, shared by the owner API and the OAuth resolver. */
export function connectionStore(
  table: TableClient, audit: Pick<SpaceStore, 'appendAudit'>, clock: () => number = Date.now,
) {
  const timestamp = () => new Date(clock()).toISOString();
  async function read(owner: Owner, connectionId: string) {
    if (!/^conn_[\w-]{1,100}$/.test(connectionId)) return null;
    try {
      const row = await table.getEntity<Row>(partitionKey, connectionId);
      const record = decode(row, connectionId);
      return ownsConnection(owner, record) ? { record, etag: row.etag } : null;
    } catch (error) {
      // Only a missing row means "no connection". A missing table or other failure must surface.
      if (isMissingEntity(error)) return null;
      throw error;
    }
  }
  // The ETag makes a revocation win over any permission change that read the older record.
  async function change(owner: Owner, connectionId: string, next: (previous: McpConnectionRecord) => McpConnectionRecord) {
    return retry(async () => {
      const row = await read(owner, connectionId);
      if (!row) throw new ConnectionError(404, 'Connection not found');
      const record = next(row.record);
      if (record !== row.record) await table.updateEntity(encode(record), 'Replace', { etag: row.etag });
      return { previous: row.record, record };
    });
  }
  return {
    async list(owner: Owner) {
      const records: McpConnectionRecord[] = [];
      for await (const row of table.listEntities<Row>({
        queryOptions: { filter: "PartitionKey eq '" + partitionKey + "'" },
      })) {
        const record = decode(row, row.rowKey!);
        if (ownsConnection(owner, record)) records.push(record);
      }
      return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.connectionId.localeCompare(b.connectionId));
    },
    async get(owner: Owner, connectionId: string) {
      return (await read(owner, connectionId))?.record ?? null;
    },
    /** The current record, or null unless it is active, unexpired and owned by this principal. */
    async live(owner: Owner, connectionId: unknown) {
      const record = typeof connectionId === 'string' ? (await read(owner, connectionId))?.record : undefined;
      return record && isConnectionActive(record, clock()) ? record : null;
    },
    /** Extend a live OAuth connection without overwriting concurrent changes. */
    async renew(owner: Owner, connectionId: string, now: number, expires: number) {
      return retry(async () => {
        const row = await read(owner, connectionId);
        if (!row || row.record.kind !== 'oauth' || !isConnectionActive(row.record, clock())) return false;
        const { record, etag } = row;
        check(etag, 'Missing connection version');
        // An overlapping renewal or request may already have recorded a later time.
        const expiresAt = new Date(Math.max(expires, Date.parse(record.expiresAt ?? '') || 0)).toISOString();
        const lastUsedAt = new Date(Math.max(now, Date.parse(record.lastUsedAt ?? '') || 0)).toISOString();
        await table.updateEntity(encode({ ...record, expiresAt, lastUsedAt }), 'Replace', { etag });
        return true;
      });
    },
    async create(actor: Actor, input: CreateConnectionInput) {
      const why = connectionReason(input.why, 'Connect a new client');
      const record = newConnectionRecord(actor, input, timestamp());
      try {
        await table.createEntity(encode(record));
      } catch (error) {
        if (status(error) === 409) throw new ConnectionError(409, 'Connection already exists');
        throw error;
      }
      await audit.appendAudit(connectionAudit(actor, 'connection.create', record, why));
      return record;
    },
    async update(actor: Actor, input: UpdateConnectionGrantsInput) {
      const why = connectionReason(input.why, 'Change connection permissions');
      const { previous, record } = await change(actor, input.connectionId,
        current => updatedConnection(current, input, timestamp()));
      await audit.appendAudit(connectionAudit(actor, 'connection.update_grants', record, why, previous));
      return record;
    },
    async revoke(actor: Actor, connectionId: string, why: string) {
      const { previous, record } = await change(actor, connectionId, current => {
        if (current.status === 'revoked') return current;
        const at = timestamp();
        return { ...current, status: 'revoked', revokedAt: at, updatedAt: at };
      });
      await audit.appendAudit(connectionAudit(actor, 'connection.revoke', record, why, previous));
      return record;
    },
    /** Best effort, at most once a minute. Usage tracking must never fail a request. */
    async touch(record: McpConnectionRecord) {
      if (record.lastUsedAt && clock() - Date.parse(record.lastUsedAt) < touchInterval) return;
      try {
        await table.updateEntity({ partitionKey, rowKey: record.connectionId, lastUsedAt: timestamp() }, 'Merge');
      } catch {
        // The next request tries again.
      }
    },
  };
}
export type Connections = ReturnType<typeof connectionStore>;
