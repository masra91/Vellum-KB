import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { DEFAULT_DEV_PRINCIPAL, unionScopesFromPermissions, type AuditEntry, type ChangesPage,
  type ConnectionScope, type PrincipalContext, type SpaceStore } from '@vellum/core';
import { bindFeature } from '../../../../specs/behavior/gherkin.js';
import { createStaticBearerAuthResolver, type StartedVellumServer,
  type VellumMcpToolName } from '../../../mcp-server/src/index.js';
import { AzureSpaceStore, backupSpaceTablesToBlob, gcExpiredOAuthCodes, gcOrphanBlobs,
  mintBearerToken, rebuildSpaceIndex, restoreSpaceFromBackup, runTenantMaintenance, verifyBearerToken } from '../../src/index.js';
import { privateSpace } from '../space.js';
import { memoryStore, serve } from './harness.js';
import { emulator } from '../emulator.js';

const clients = emulator();
// Separate processes, so a restore cannot read the library's own storage.
const backup = emulator();
const recovery = emulator();
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZxkAAAAASUVORK5CYII=', 'base64',
);
const since = '2000-01-01T00:00:00.000Z';
const passage = 'The original observatory notebook contains unpublished measurements.';
const calibration = 'Private telescope calibration details';
const writeReason = 'Record observatory evidence';
const readReason = 'Verify the observatory notebook';
const groups = ['sources', 'entities', 'claims', 'auditEntries'] as const;

type Actor = 'owner' | 'reader' | 'writer' | 'administrator';
type Token = Awaited<ReturnType<typeof mintBearerToken>>;

function createWorld() {
  const tenantId = randomUUID();
  const spaceId = randomUUID();
  const base = '/api/spaces/' + spaceId;
  const owner = {
    ...DEFAULT_DEV_PRINCIPAL, tenantId, principalId: 'observatory-owner', connectionId: 'owner-connection',
    scopes: [...new Set<ConnectionScope>([...DEFAULT_DEV_PRINCIPAL.scopes, 'admin', 'audit_read'])],
    allowedSpaces: [spaceId], trustedDirectAdd: true,
  } satisfies PrincipalContext;
  const reader: PrincipalContext = { ...owner, connectionId: 'reader-connection', scopes: ['read'] };
  const connected = (tier: 'write' | 'admin'): PrincipalContext => ({
    ...owner, connectionId: tier + '-connection', spacePermissions: { [spaceId]: tier },
    scopes: unionScopesFromPermissions({ [spaceId]: tier }), trustedDirectAdd: false,
  });
  const keys = { owner: randomUUID(), reader: randomUUID(), writer: randomUUID(), administrator: randomUUID() };
  let server: StartedVellumServer;
  let store: SpaceStore;
  let clock = Date.now();
  const azure = new AzureSpaceStore({ ...clients, now: () => clock });

  async function request(actor: Actor, path: string, body?: object) {
    return fetch(server.url + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + keys[actor], accept: 'application/json, text/event-stream',
        'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function rpc(actor: Actor, name: VellumMcpToolName, args: object = {}) {
    const response = await request(actor, '/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { spaceId, ...args } },
    });
    expect(response.status).toBe(200);
    const { result } = await response.json() as { result: { isError?: boolean; content: [{ text: string }] } };
    return result;
  }
  async function get<T>(actor: Actor, path: string): Promise<T> {
    const response = await request(actor, path);
    expect(response.status).toBe(200);
    return response.json() as Promise<T>;
  }

  return {
    owner, reader, keys, spaceId, tenantId, azure, base, request, rpc, get,
    get store() { return store; },
    async start(storage: string) {
      if (storage === 'memory') {
        store = memoryStore();
      } else {
        expect(storage).toBe('Azure');
        store = azure;
      }
      await store.upsertSpace(privateSpace(owner, spaceId, 'Observatory library', since));
      const auth = createStaticBearerAuthResolver(new Map([
        [keys.owner, owner], [keys.reader, reader],
        [keys.writer, connected('write')], [keys.administrator, connected('admin')],
      ]));
      server = await serve({ store, auth });
    },
    records: [] as Array<{ id: string; auditId: string }>,
    entityId: 'observatory', claimId: '',
    denied: undefined as Response | undefined,
    conflict: '',
    audit: [] as AuditEntry[], repeatedAudit: [] as AuditEntry[],
    pages: [] as ChangesPage[], referenceAudit: [] as AuditEntry[], readerPage: undefined as ChangesPage | undefined,
    async poll(transport: string, afterSequence: number, limit = 50): Promise<ChangesPage> {
      if (transport === 'REST') return get('owner', base + '/changes?afterSequence=' + afterSequence + '&limit=' + limit);
      const result = await rpc('owner', 'kb_list_changes', { afterSequence, limit });
      expect(result.isError, result.content[0].text).toBeFalsy();
      return JSON.parse(result.content[0].text);
    },
    changeError: '',
    afterLatest: undefined as ChangesPage | undefined,
    expiredRows: [] as Array<[string, string]>, activeRows: [] as Array<[string, string]>,
    activeToken: undefined as Token | undefined,
    orphan: undefined as ReturnType<typeof clients.container.getBlockBlobClient> | undefined,
    backupPath: '', snapshotSequence: 0,
    maintenance: undefined as Awaited<ReturnType<typeof runTenantMaintenance>> | undefined,
    missingFile: '',
    restored: new AzureSpaceStore({ table: recovery.table, container: recovery.container, now: () => clock }),
    advanceClock() { clock += 90_000_000; },
    async changes(actor: Actor, transport: string, options: { limit: number; cursor?: string; kinds?: ('source' | 'entity')[]; since?: string }) {
      if (transport === 'MCP') {
        const result = await rpc(actor, 'kb_list_changes', { since, ...options });
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text) as ChangesPage;
      }
      const params = new URLSearchParams({ since: options.since ?? since, limit: String(options.limit) });
      if (options.cursor !== undefined) params.set('cursor', options.cursor);
      if (options.kinds) params.set('kinds', options.kinds.join(','));
      const response = await request(actor, base + '/changes?' + params);
      if (response.status === 400) return (await response.json() as { error: string }).error;
      expect(response.status).toBe(200);
      return await response.json() as ChangesPage;
    },
  };
}

test.each(['memory', 'Azure'])('%s rejects numbered audit polls over live REST and MCP', async storage => {
  const w = createWorld();
  await w.start(storage);
  for (const title of ['One', 'Two', 'Three'])
    await w.store.addSource(w.owner, { spaceId: w.spaceId, title, content: title, autoEnqueueExtract: false, why: writeReason });
  const path = w.base + '/changes?';
  const timed = await w.get<ChangesPage>('owner', path + 'since=' + since + '&kinds=audit');
  expect(timed.auditEntries.length).toBeGreaterThanOrEqual(3);
  const audit = await w.rpc('owner', 'kb_list_changes', { since, kinds: ['audit'] });
  expect(audit.isError).toBeFalsy();
  expect(JSON.parse(audit.content[0].text).auditEntries.length).toBeGreaterThanOrEqual(3);
  for (const [afterSequence, kinds] of [[0, ['source', 'audit']], [3, ['audit']]] as const) {
    const rest = await w.request('owner', path + 'afterSequence=' + afterSequence + '&limit=1&kinds=' + kinds.join(','));
    expect.soft(rest.status).toBe(400);
    expect.soft(await rest.json()).toMatchObject({ error: expect.stringContaining('audit_query') });
    const mcp = await w.rpc('owner', 'kb_list_changes', { afterSequence, kinds, limit: 1 });
    expect.soft(mcp.isError).toBe(true);
    expect.soft(JSON.parse(mcp.content[0].text)).toMatchObject({ code: 'INVALID_INPUT', error: expect.stringContaining('audit_query') });
  }
});

type World = ReturnType<typeof createWorld>;
function page(result: ChangesPage | string): ChangesPage {
  if (typeof result === 'string') throw new Error(result);
  return result;
}
const auditPath = (w: World) => w.base + '/audit';
const passagePath = (w: World) => w.base + '/sources/' + w.records[0]!.id + '/passage?why=' + encodeURIComponent(readReason);

async function seedAuthRows(w: World, partition: 'code' | 'session-revoked') {
  for (const [rows, expires] of [[w.expiredRows, 0], [w.activeRows, Date.now() + 3_600_000]] as const) {
    const rowKey = randomUUID();
    await clients.tokens.createEntity({ partitionKey: partition, rowKey, expires });
    rows.push([partition, rowKey]);
  }
}

const scheduledSpaces = ['first', 'second', 'third'];
const laterSpace = 'new-library';

function abandonedUpload(w: World, spaceId: string) {
  return clients.container.getBlockBlobClient(w.tenantId + '/' + spaceId + '/staging/abandoned-upload');
}

async function expectBackup(w: World, spaceId: string) {
  const prefix = w.tenantId + '/' + spaceId + '/backups/';
  const backups = await Array.fromAsync(clients.container.listBlobsFlat({ prefix }));
  expect(backups).toHaveLength(1);
  const data = await clients.container.getBlobClient(backups[0]!.name).downloadToBuffer();
  const rows = data.toString().trim().split('\n').map(line => JSON.parse(line));
  expect(rows).toContainEqual(expect.objectContaining({ rowKey: 'head!', partitionKey: w.tenantId + '__' + spaceId }));
}

async function expectSearchSnapshot(w: World, spaceId: string) {
  const row = await clients.table.getEntity<{ data: string }>(w.tenantId + '__' + spaceId, 'head!');
  const { indexSequence, indexHash } = JSON.parse(row.data);
  const path = w.tenantId + '/' + spaceId + '/index/library-' + indexSequence + '.db';
  const bytes = await clients.container.getBlobClient(path).downloadToBuffer();
  expect(bytes.subarray(0, 16).toString()).toBe('SQLite format 3\0');
  expect(indexHash).toBe(createHash('sha256').update(bytes).digest('hex'));
}

bindFeature<ReturnType<typeof createWorld>>(new URL('../../../../specs/behavior/09-audit-changes-and-maintenance.feature', import.meta.url),
  bind => {
    bind('a private library in {storage} contains two sources', async (w, _, storage) => {
      await w.start(storage);
      for (const [content, title] of [[passage, 'Notebook'], [calibration, 'Calibration']] as const) {
        const result = await w.rpc('owner', 'kb_add_source', {
          kind: 'note', title, content, why: writeReason,
        });
        expect(result.isError, result.content[0].text).toBeFalsy();
        const { source, auditEntryId } = JSON.parse(result.content[0].text);
        w.records.push({ id: source.id, auditId: auditEntryId });
      }
    });
    bind('the owner reads an original passage and a read-only connection is denied the same action', async w => {
      const result = await w.get<object>('owner', passagePath(w));
      expect(JSON.stringify(result)).toContain(passage);
      const denied = await w.rpc('reader', 'kb_get_source_passage', { sourceId: w.records[0]!.id });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toMatch(/missing required scope/i);
    });
    bind('the audit trail shows the writes, the read and the denial with their actors and reasons', async w => {
      const { entries } = await w.get<{ entries: AuditEntry[] }>('owner', auditPath(w));
      const patterns: Array<Partial<AuditEntry>> = [
        ...w.records.map(({ auditId }) => ({ id: auditId, action: 'kb.source.add' as const, why: writeReason,
          principalId: w.owner.principalId, connectionId: w.owner.connectionId, outcome: 'ok' as const })),
        { action: 'kb.source.read_passage', why: readReason, principalId: w.owner.principalId,
          connectionId: w.owner.connectionId, outcome: 'ok' },
        { action: 'auth.denied', why: expect.stringMatching(/missing required scope/), principalId: w.reader.principalId,
          connectionId: w.reader.connectionId, outcome: 'rejected',
          serverSeen: expect.objectContaining({ reason: 'missing_scope' }) },
      ];
      expect(entries).toEqual(expect.arrayContaining(patterns.map(pattern => expect.objectContaining(pattern))));
      w.audit = entries;
    });
    const unexplained = { title: 'Dome log', content: 'The dome opened at dusk.', idempotencyKey: 'dome', autoEnqueueExtract: false };
    const additions = async (w: World) => (await w.get<{ entries: AuditEntry[] }>('owner', auditPath(w))).entries
      .filter(entry => entry.action === 'kb.source.add').map(({ outcome, why }) => [outcome, why]);
    bind('the owner adds a source without giving a reason', async w => {
      const result = await w.rpc('owner', 'kb_add_source', unexplained);
      expect(result.isError, result.content[0].text).toBeFalsy();
    });
    bind('the audit trail records which source was added', async w => {
      expect(await additions(w)).toContainEqual(['ok', 'Added note: Dome log']);
    });
    bind('the owner sends different text under the same request key', async w => {
      const result = await w.rpc('owner', 'kb_add_source', { ...unexplained, title: 'Changed log', content: 'Something else.' });
      expect(result.isError).toBe(true);
      w.conflict = result.content[0].text;
    });
    bind('the request is refused and the audit trail records a rejected write', async w => {
      expect(w.conflict).toMatch(/conflict/i);
      expect(await additions(w)).toContainEqual(['rejected', 'Rejected kb.source.add']);
    });
    bind('the audit trail does not say the refused source was added', async w => {
      expect(JSON.stringify(await additions(w))).not.toContain('Changed log');
    });
    bind('the audit trail omits the credentials and original passage', w => {
      for (const privateValue of [...Object.values(w.keys), passage, calibration]) {
        expect(JSON.stringify(w.audit)).not.toContain(privateValue);
      }
    });
    bind('the owner inspects the same recorded activity again', async w => {
      const result = await w.rpc('owner', 'audit_query');
      expect(result.isError).toBeFalsy();
      w.repeatedAudit = JSON.parse(result.content[0].text).entries;
    });
    bind('the original entries are identical', w => {
      const ids = new Set(w.audit.map(row => row.id));
      expect(w.repeatedAudit.filter(row => ids.has(row.id))).toEqual(w.audit);
    });
    bind('connections with read or write access try to inspect the audit trail', async w => {
      for (const actor of ['reader', 'writer'] as const) {
        w.denied = await w.request(actor, auditPath(w));
        const result = await w.rpc(actor, 'audit_query');
        expect(w.denied.status, actor).toBe(403);
        expect(result.isError, actor).toBe(true);
        expect(result.content[0].text, actor).not.toContain(w.records[0]!.auditId);
      }
    });
    bind('access is denied', async w => {
      expect(await w.denied!.json()).toEqual({ error: expect.stringMatching(/missing required scope/) });
    });
    bind('a connection with admin access inspects the audit trail', async w => {
      const result = await w.rpc('administrator', 'audit_query');
      expect(result.isError).toBeFalsy();
      w.repeatedAudit = JSON.parse(result.content[0].text).entries;
    });
    bind('it sees the same original entries as the owner', w => {
      const ids = new Set(w.audit.map(row => row.id));
      expect(w.repeatedAudit.filter(row => ids.has(row.id))).toEqual(w.audit);
    });
    bind('the library has indexed an entity and a claim', async w => {
      const lease = await w.store.claimWork(w.owner, { spaceId: w.spaceId, capabilities: ['extract_source'] });
      expect(lease).toBeTruthy();
      const work = lease!.workItem;
      const sourceId = w.records[0]!.id;
      const result = await w.store.commitWork(w.owner, {
        spaceId: w.spaceId, workItemId: work.id, leaseToken: work.leaseToken!, why: writeReason,
        idempotencyKey: 'index-notebook', result: {
          entities: [{ id: w.entityId, kind: 'place', name: 'Observatory', summary: 'Observatory notebook',
            derivedFrom: [sourceId] }],
          claims: [{ statement: 'The observatory keeps records', subjectEntityId: w.entityId, status: 'fact',
            quotes: [{ sourceId, quote: 'observatory notebook' }] }],
        },
      });
      w.claimId = result.savedClaimIds[0]!;
    });
    bind('the owner follows every change page over {interface}', async (w, _, transport) => {
      w.referenceAudit = (await w.get<{ entries: AuditEntry[] }>('owner', auditPath(w))).entries;
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const next = page(await w.changes('owner', transport, { limit: 2, cursor }));
        w.pages.push(next);
        if (!next.hasMore) {
          expect(next.nextCursor).toBeUndefined();
          return;
        }
        expect(next.nextCursor).toBeTruthy();
        expect(next.nextCursor).not.toBe(cursor);
        cursor = next.nextCursor;
      }
      throw Error('Change pagination never completed');
    });
    bind('all visible source, entity, claim and audit changes appear exactly once', w => {
      const ids = Object.fromEntries(groups.map(group => [group, w.pages.flatMap(p => p[group].map(row => row.id))]));
      expect(w.pages[0]!.items.map(i => i.kind)).toEqual(['source', 'entity']);
      expect(ids.sources).toEqual(w.records.map(row => row.id).reverse());
      expect(ids.entities).toEqual([w.entityId]);
      expect(ids.claims).toEqual([w.claimId]);
      expect(ids.auditEntries).toEqual(expect.arrayContaining(w.referenceAudit.map(row => row.id)));
      expect(ids.auditEntries).toHaveLength(w.referenceAudit.length + 1);
      for (const [, entries] of Object.entries(ids)) expect(new Set(entries).size).toBe(entries.length);
    });
    bind('the total counts agree on every page', w => {
      expect(w.pages.length).toBeGreaterThan(1);
      const totals = Object.fromEntries(groups.map(group => [group, w.pages.reduce((count, p) => count + p[group].length, 0)]));
      for (const result of w.pages) {
        expect(result.totalCounts).toEqual(totals);
        expect(groups.reduce((count, group) => count + result[group].length, 0)).toBeLessThanOrEqual(2);
      }
    });
    bind('the owner requests changes after the latest activity over {interface}', async (w, _, transport) => {
      w.afterLatest = page(await w.changes('owner', transport, { limit: 2, since: '2100-01-01T00:00:00.000Z' }));
    });
    bind('the change feed is empty', w => {
      for (const group of groups) {
        expect(w.afterLatest![group]).toEqual([]);
        expect(w.afterLatest!.totalCounts[group]).toBe(0);
      }
      expect(w.afterLatest!.hasMore).toBe(false);
    });
    bind('a read-only connection opens the change feed over {interface}', async (w, _, transport) => {
      w.readerPage = page(await w.changes('reader', transport, { limit: 50 }));
    });
    bind('the source summaries omit original text and audit activity', w => {
      const result = w.readerPage!;
      expect(result.sources).toHaveLength(2);
      for (const source of result.sources) expect(source.preview).toBe('');
      expect(result.auditEntries).toEqual([]);
      expect(result.totalCounts).toMatchObject({ sources: 2, auditEntries: 0 });
      expect(JSON.stringify(result)).not.toContain(calibration);
      expect(JSON.stringify(result)).not.toContain(passage);
    });
    bind('a reader saves the first change number over {interface}', async (w, _, transport) => {
      const first = await w.poll(transport, 0, 1);
      expect(first).toMatchObject({ headSequence: 2, nextSequence: 1, hasMore: true });
      w.pages.push(first);
    });
    bind('another source arrives before the next page', async w => {
      const result = await w.store.addSource(w.owner, {
        spaceId: w.spaceId, why: writeReason, content: 'New observation', title: 'Night sky',
      });
      w.records.push({ id: result.source.id, auditId: result.auditEntryId });
    });
    bind('both readers can resume over {interface} without losing a source or its queued job', async (w, _, transport) => {
      const first = w.pages[0]!;
      const rest = await w.poll(transport, first.nextSequence);
      const independent = await w.poll(transport, 0);
      expect(independent.items).toEqual([...first.items, ...rest.items]);
      expect(independent.items).toMatchObject(w.records.flatMap(({ id }, i) => [
        { sequence: i + 1, kind: 'source', id }, { sequence: i + 1, kind: 'work_item', status: 'queued' },
      ]));
      expect(rest).toMatchObject({ nextSequence: 3, headSequence: 3, hasMore: false });
      w.pages.push(rest);
    });
    bind('reading again after the last number returns no changes over {interface}', async (w, _, transport) => {
      expect(await w.poll(transport, w.pages.at(-1)!.nextSequence))
        .toMatchObject({ items: [], nextSequence: 3, headSequence: 3, hasMore: false });
    });
    bind('the owner reuses a source continuation for entity changes over {interface}', async (w, _, transport) => {
      const first = page(await w.changes('owner', transport, { limit: 1, kinds: ['source'] }));
      expect(first.nextCursor).toBeTruthy();
      const result = await w.changes('owner', transport, { limit: 1, kinds: ['entity'], cursor: first.nextCursor });
      w.changeError = typeof result === 'string' ? result : '';
    });
    bind('the owner uses a malformed change continuation over {interface}', async (w, _, transport) => {
      const result = await w.changes('owner', transport, { limit: 1, cursor: 'invalid!' });
      w.changeError = typeof result === 'string' ? result : '';
    });
    bind('the continuation is rejected', w => expect(w.changeError).toMatch(/invalid .*cursor/i));
    bind('Azure holds active and expired OAuth authorization codes', w => seedAuthRows(w, 'code'));
    bind('Azure holds active and expired browser session revocation records', w => seedAuthRows(w, 'session-revoked'));
    bind('Azure holds active and expired personal access tokens', async w => {
      for (const expires of [0, Date.now() + 3_600_000, undefined]) {
        const grant = await mintBearerToken(clients.tokens, {
          tenantId: w.tenantId, principalId: w.owner.principalId, allowedSpaces: [w.spaceId], connectionId: 'pat',
          label: 'Observatory access', scopes: ['read'], enabled: true,
          dailyItemQuota: 1, trustedDirectAdd: false,
          ...(expires === undefined ? {} : { expiresAt: new Date(expires).toISOString() }),
        });
        const rows = expires === 0 ? w.expiredRows : w.activeRows;
        rows.push(['pat', grant.record.tokenHash]);
        if (expires) w.activeToken = grant;
      }
    });
    bind('the operator runs scheduled authentication cleanup', () => gcExpiredOAuthCodes(clients.tokens));
    bind('only the expired authentication records are removed', async w => {
      for (const [partition, id] of w.expiredRows) {
        await expect(clients.tokens.getEntity(partition, id)).rejects.toMatchObject({ statusCode: 404 });
      }
      for (const [partition, id] of w.activeRows) {
        await expect(clients.tokens.getEntity(partition, id)).resolves.toMatchObject({ rowKey: id });
      }
    });
    bind('the active personal access token still authenticates', async w => {
      const principal = await verifyBearerToken(clients.tokens, w.activeToken!.token, id => id === w.owner.principalId);
      expect(principal).toMatchObject({ tenantId: w.tenantId, principalId: w.owner.principalId, scopes: ['read'] });
    });
    bind('Azure holds an old unreferenced upload', async w => {
      w.orphan = clients.container.getBlockBlobClient(w.tenantId + '/' + w.spaceId + '/staging/abandoned-upload');
      await w.orphan.upload('abandoned', 9);
      w.advanceClock();
    });
    bind('the operator rebuilds the search snapshot and backs up the library', async w => {
      w.snapshotSequence = await rebuildSpaceIndex(w.azure, w.tenantId, w.spaceId);
      expect(w.snapshotSequence).toBeGreaterThan(0);
      w.backupPath = await backupSpaceTablesToBlob(w.azure, w.tenantId, w.spaceId);
    });
    bind('the operator collects unreferenced storage', async w => {
      expect(await gcOrphanBlobs(w.azure, w.tenantId, w.spaceId, 86_400_000)).toBeGreaterThan(0);
    });
    bind('the unreferenced upload is gone', async w => expect(await w.orphan!.exists()).toBe(false));
    bind('the backup still contains the indexed library records', async w => {
      const data = await clients.container.getBlobClient(w.backupPath).downloadToBuffer();
      const rows = data.toString().trim().split('\n').map(line => JSON.parse(line));
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ rowKey: 'head!' }),
        ...['source!' + w.records[0]!.id, 'entity!' + w.entityId, 'claim!' + w.claimId]
          .map(rowKey => expect.objectContaining({ rowKey })),
      ]));
    });
    bind('the indexed evidence stays searchable and the original passage stays available', async w => {
      const search = await w.get<{ indexSequence: number; hits: Array<{ id: string }> }>(
        'owner', w.base + '/search?q=observatory',
      );
      expect(search.indexSequence).toBe(w.snapshotSequence);
      expect(search.hits.map(hit => hit.id)).toEqual(expect.arrayContaining([w.entityId, w.claimId, w.records[0]!.id]));
      expect(JSON.stringify(await w.get('owner', passagePath(w)))).toContain(passage);
    });
    bind('a tenant has three libraries with old unreferenced uploads', async w => {
      for (const spaceId of scheduledSpaces) {
        await w.azure.upsertSpace(privateSpace(w.owner, spaceId, spaceId, since));
        await abandonedUpload(w, spaceId).upload('abandoned', 9);
      }
      w.advanceClock();
      const otherTenant = { ...w.owner, tenantId: w.tenantId + '-other' };
      await w.azure.upsertSpace(privateSpace(otherTenant, 'unrelated', 'Unrelated library', since));
    });
    bind("the second library's search snapshot cannot be replaced", async w => {
      const head = await w.azure.getSpace(w.tenantId, 'second');
      const path = w.tenantId + '/second/index/library-' + head!.headSequence + '.db';
      await clients.container.getBlockBlobClient(path).upload('corrupt', 7);
    });
    bind('nightly maintenance runs for the tenant', async w => {
      w.maintenance = await runTenantMaintenance({ store: w.azure, tokens: clients.tokens, tenantId: w.tenantId });
    });
    bind('both healthy libraries have a backup and a rebuilt search index', async w => {
      for (const spaceId of ['first', 'third']) {
        await expectBackup(w, spaceId);
        await expectSearchSnapshot(w, spaceId);
      }
    });
    bind("all three libraries' unreferenced uploads are gone", async w => {
      for (const spaceId of scheduledSpaces) expect(await abandonedUpload(w, spaceId).exists()).toBe(false);
    });
    bind("the maintenance report identifies only the second library's index rebuild as failed", async w => {
      expect(w.maintenance!.spaces.toSorted()).toEqual(scheduledSpaces);
      expect(w.maintenance!.failures).toEqual([{ spaceId: 'second', step: 'index rebuild' }]);
      await expectBackup(w, 'second');
    });
    bind("nightly maintenance has run for the tenant's initial library", async w => {
      await w.azure.createSpaceIfMissing(privateSpace(w.owner, w.spaceId, 'Initial library', since));
      const firstRun = await runTenantMaintenance({ store: w.azure, tokens: clients.tokens, tenantId: w.tenantId });
      expect(firstRun).toMatchObject({ spaces: [w.spaceId], failures: [], backups: [{ spaceId: w.spaceId, offsite: false }] });
    });
    bind('the tenant administrator creates another library', async w => {
      await w.azure.createSpace({ ...w.owner, allowedSpaces: ['*'] }, { name: 'New library', spaceId: laterSpace });
      await abandonedUpload(w, laterSpace).upload('abandoned', 9);
      w.advanceClock();
    });
    bind('the new library has a backup and a rebuilt search index and its unreferenced upload is gone', async w => {
      expect(w.maintenance!.spaces).toEqual(expect.arrayContaining([w.spaceId, laterSpace]));
      expect(w.maintenance!.failures).toEqual([]);
      await expectBackup(w, laterSpace);
      await expectSearchSnapshot(w, laterSpace);
      expect(await abandonedUpload(w, laterSpace).exists()).toBe(false);
    });
    bind('the library holds an uploaded image', async w => {
      const { source } = await w.azure.addFileSource(w.owner, {
        spaceId: w.spaceId, filename: 'dome.png', mimeType: 'image/png', bytes: image, why: writeReason,
      });
      w.records.push({ id: source.id, auditId: '' });
    });
    bind('nightly maintenance runs with a separate backup account', async w => {
      w.maintenance = await runTenantMaintenance({
        store: w.azure, tokens: clients.tokens, tenantId: w.tenantId, backupContainer: backup.container,
      });
    });
    bind('the report gives the number and total size of the source files copied', w => {
      expect(w.maintenance!.failures).toEqual([]);
      expect(w.maintenance!.backups).toEqual([expect.objectContaining({
        spaceId: w.spaceId, offsite: true, filesCopied: 3, filesSkipped: 0,
        bytesCopied: passage.length + calibration.length + image.length,
      })]);
    });
    bind('the report shows that no source file was copied again', w => {
      expect(w.maintenance!.failures).toEqual([]);
      expect(w.maintenance!.backups).toEqual([expect.objectContaining({
        filesCopied: 0, bytesCopied: 0, filesSkipped: 3, bytesSkipped: passage.length + calibration.length + image.length,
      })]);
    });
    bind('the operator restores the library into empty storage', async w => {
      expect(w.maintenance!.failures).toEqual([]);
      const result = await restoreSpaceFromBackup(w.restored, backup.container, w.tenantId, w.spaceId);
      w.backupPath = result.path;
      w.snapshotSequence = result.indexSequence;
    });
    bind('every restored record matches the backup', async w => {
      const data = await backup.container.getBlobClient(w.backupPath).downloadToBuffer();
      const saved = data.toString().trim().split('\n').map(line => JSON.parse(line)).filter(row => row.rowKey !== 'head!');
      expect(saved.map(row => row.rowKey)).toEqual(expect.arrayContaining(['entity!' + w.entityId, 'claim!' + w.claimId]));
      for (const row of saved) {
        const restored = await recovery.table.getEntity<{ data: string }>(row.partitionKey, row.rowKey);
        expect(restored).toMatchObject({ data: row.data, sequence: row.sequence });
      }
    });
    bind('every restored source file matches its recorded hash', async w => {
      const { sources } = await w.restored.listSources(w.owner, w.spaceId);
      expect(sources.map(source => source.id).sort()).toEqual(w.records.map(row => row.id).sort());
      for (const source of sources) {
        const bytes = await recovery.container.getBlobClient(source.blobRef).downloadToBuffer();
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(source.contentHash);
      }
    });
    bind('the restored library can be searched and its original passage can be read', async w => {
      const search = await w.restored.search(w.owner, w.spaceId, 'observatory');
      expect(search.indexSequence).toBe(w.snapshotSequence);
      expect(search.hits.map(hit => hit.id)).toEqual(expect.arrayContaining([w.entityId, w.claimId, w.records[0]!.id]));
      expect((await w.restored.getSource(w.owner, w.spaceId, w.records[0]!.id))?.rawContent).toBe(passage);
    });
    bind("an original source file has disappeared from the library's storage", async w => {
      w.missingFile = w.tenantId + '/' + w.spaceId + '/sources/' + w.records[1]!.id + '/raw.txt';
      await clients.container.deleteBlob(w.missingFile);
    });
    bind('the maintenance report names the missing source file and marks the backup as failed', w => {
      expect(w.maintenance!.backups).toEqual([]);
      expect(w.maintenance!.failures).toContainEqual({
        spaceId: w.spaceId, step: 'backup', fileCount: 1, files: [{ path: w.missingFile, problem: 'missing' }],
      });
    });
    return createWorld;
  });
