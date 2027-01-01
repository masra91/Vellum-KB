import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  allowedSpacesFromPermissions, canManageConnections, connectionName, effectiveSpacePermission, InMemorySpaceStore,
  isSpacePermission, MCP_TOOL_PERMISSIONS, newConnectionRecord, normalizeConnectionRecord, normalizeSpacePermissions,
  principalForSpace, reconnectedConnection, scopesForSpacePermission, updatedConnection, unionScopesFromPermissions, type McpConnectionRecord, type PrincipalContext, type SpacePermission,
  type UpdateConnectionGrantsInput,
} from './index.js';

const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', displayName: 'Owner', authMethod: 'microsoft', connectionId: 'viewer',
  allowedSpaces: ['*'], scopes: ['admin'],
};
const read = ['read', 'read_sources', 'queue_read'];
const worker = [...read, 'queue_work'];
const companion = [...read, 'add_source', 'suggest', 'review_answer'];
const combined = [...worker, 'add_source', 'suggest', 'review_answer'];

describe('space permissions', () => {
  test('worker and companion grant independent scopes', () => {
    expect(Object.values(MCP_TOOL_PERMISSIONS)).toHaveLength(27);
    expect(scopesForSpacePermission('none')).toEqual([]);
    expect(scopesForSpacePermission('read')).toEqual(read);
    expect(scopesForSpacePermission('worker')).toEqual(worker);
    expect(scopesForSpacePermission('companion')).toEqual(companion);
    expect(scopesForSpacePermission('worker+companion')).toEqual(combined);
    expect(scopesForSpacePermission('write')).toEqual(combined);
    expect(scopesForSpacePermission('admin')).toEqual([...combined, 'review_decide', 'queue_admin', 'audit_read', 'admin']);
    expect(scopesForSpacePermission('owner' as SpacePermission)).toEqual([]);
    scopesForSpacePermission('read').push('admin');
    expect(scopesForSpacePermission('read')).toEqual(read);
  });

  test('normalizing drops none and rejects unknown roles, unsafe spaces and non-objects', () => {
    expect(isSpacePermission('toString')).toBe(false);
    const map = normalizeSpacePermissions({ alpha: 'read', beta: 'none', 'gamma-1': 'admin', delta: 'write' });
    expect({ ...map }).toEqual({ alpha: 'read', 'gamma-1': 'admin', delta: 'worker+companion' });
    expect(Object.getPrototypeOf(map)).toBeNull();
    for (const input of [
      null, undefined, 'read', ['read'], { alpha: 'owner' }, { alpha: undefined }, { '*': 'admin' }, { '': 'read' },
      { 'a/b': 'read' }, { a__b: 'read' }, { constructor: 'read' }, { prototype: 'read' }, { toString: 'none' },
      JSON.parse('{"__proto__":"admin"}'), { ['x'.repeat(181)]: 'read' },
    ]) expect(() => normalizeSpacePermissions(input), JSON.stringify(input)).toThrow(/Invalid/);
  });

  test('derives allowed spaces and the union of scopes', () => {
    expect(allowedSpacesFromPermissions({ beta: 'write', alpha: 'read', gamma: 'none' })).toEqual(['alpha', 'beta']);
    expect(unionScopesFromPermissions({})).toEqual([]);
    expect(unionScopesFromPermissions({ alpha: 'worker', beta: 'companion' })).toEqual(combined);
  });

  test('a map is authoritative: unlisted and inherited names are none whatever the flat grants say', () => {
    const mixed: PrincipalContext = {
      ...owner, spacePermissions: { alpha: 'worker', beta: 'companion', odd: 'root' as SpacePermission },
    };
    expect(['alpha', 'beta', 'gamma', 'odd', 'toString', '__proto__'].map(id => effectiveSpacePermission(mixed, id)))
      .toEqual(['worker', 'companion', 'none', 'none', 'none', 'none']);
    const scoped = principalForSpace(mixed, 'alpha');
    expect(scoped).toMatchObject({ allowedSpaces: ['alpha'], scopes: worker });
    expect(principalForSpace(mixed, 'beta')).toMatchObject({ allowedSpaces: ['beta'], scopes: companion });
    expect(principalForSpace(scoped, 'beta')).toMatchObject({ allowedSpaces: [], scopes: [] });
    expect(principalForSpace(mixed, 'gamma')).toMatchObject({ allowedSpaces: [], scopes: [] });
    expect(principalForSpace(owner, 'gamma')).toBe(owner);
    expect([canManageConnections(owner), canManageConnections(mixed)]).toEqual([true, false]);
  });

  test('principals without a map keep their flat grants', () => {
    const legacy = { ...owner, allowedSpaces: ['alpha'], scopes: scopesForSpacePermission('write') };
    expect([effectiveSpacePermission(legacy, 'alpha'), effectiveSpacePermission(legacy, 'beta')]).toEqual(['worker+companion', 'none']);
  });

  test('names are trimmed, single-line and bounded', () => {
    expect(connectionName('  My\n helper ')).toBe('My  helper');
    for (const name of ['', ' \u0000 ', 'x'.repeat(81), 1]) expect(() => connectionName(name)).toThrow(/1–80/);
  });
});

describe('lasting agents', () => {
  const at = '2026-01-01T00:00:00.000Z', later = '2026-02-01T00:00:00.000Z', expiresAt = '2026-03-03T00:00:00.000Z';
  const create = (kind: 'oauth' | 'bearer' = 'oauth') => newConnectionRecord(owner, {
    kind, name: 'Helper', clientOrigin: 'https://claude.ai', clientLabel: 'Claude', spacePermissions: { alpha: 'write' }, expiresAt: later,
  }, at);
  const signIn = { connectionId: 'ignored', clientOrigin: 'https://chatgpt.com', clientLabel: 'ChatGPT', expiresAt };

  test('reconnecting keeps the identity and permissions and starts a new sign-in', () => {
    const record = create();
    expect(record).toMatchObject({ sessionGeneration: 1, permissionSources: { alpha: 'owner' } });
    const revoked: McpConnectionRecord = { ...record, status: 'revoked', revokedAt: at };
    for (const previous of [record, revoked]) {
      expect(reconnectedConnection(previous, signIn, later)).toEqual({
        ...record, clientOrigin: 'https://chatgpt.com', clientLabel: 'ChatGPT', expiresAt,
        sessionGeneration: 2, reconnectedAt: later, updatedAt: later,
      });
    }
    expect(() => reconnectedConnection(create('bearer'), signIn, later)).toThrow(/Only OAuth/);
    expect(() => reconnectedConnection(record, { ...signIn, expiresAt: 'never' }, later)).toThrow(/expiry/);
  });

  test('direct add is off by default, strictly boolean and limited to writable spaces', () => {
    const record = create();
    expect(record.trustedDirectAdd?.alpha).toBeUndefined();
    const grants = { connectionId: record.connectionId, spacePermissions: { alpha: 'companion', beta: 'worker' } } as const;
    for (const invalid of [{ beta: true }, { future: true }, { alpha: 1 }, ['alpha'], null]) {
      expect(() => updatedConnection(record, { ...grants, trustedDirectAdd: invalid as Record<string, boolean> }, at))
        .toThrow(/direct add/i);
    }
    const trusted = updatedConnection(record, { ...grants, trustedDirectAdd: { alpha: true } }, at);
    expect(updatedConnection(trusted, { ...grants, name: 'Surveyor' }, at).trustedDirectAdd).toEqual({ alpha: true });
    expect(updatedConnection(trusted, { ...grants, trustedDirectAdd: { alpha: false } }, at).trustedDirectAdd).toEqual({});
  });

  test('permission sources follow the granted spaces', () => {
    const changed = updatedConnection(create(), { connectionId: 'ignored', spacePermissions: { alpha: 'none', beta: 'read' } }, at);
    expect(changed).toMatchObject({ spacePermissions: { beta: 'read' }, permissionSources: { beta: 'owner' }, sessionGeneration: 1 });
    expect({ ...changed.permissionSources }).toEqual({ beta: 'owner' });
  });

  test('an owner can retain or downgrade legacy admin in the same space', () => {
    const legacy = { ...create(), spacePermissions: { alpha: 'admin' as const } };
    const change = (record: McpConnectionRecord, spacePermissions: Record<string, SpacePermission>) =>
      updatedConnection(record, { connectionId: record.connectionId, spacePermissions }, at);
    expect(change(legacy, { alpha: 'admin', beta: 'worker' }).spacePermissions).toEqual({ alpha: 'admin', beta: 'worker' });
    const downgraded = change(legacy, { alpha: 'companion' });
    expect(downgraded.spacePermissions).toEqual({ alpha: 'companion' });
    expect(() => change(downgraded, { alpha: 'admin' })).toThrow(/only be retained/);
    expect(() => change(legacy, { beta: 'admin' })).toThrow(/only be retained/);
  });

  test('older records read as the first sign-in with owner grants, and damaged ones are refused', () => {
    const { sessionGeneration: _, permissionSources: __, ...legacy } = create();
    expect(normalizeConnectionRecord(legacy)).toEqual({ ...legacy, sessionGeneration: 1, permissionSources: { alpha: 'owner' } });
    for (const damage of [
      { sessionGeneration: 0 }, { sessionGeneration: 1.5 }, { sessionGeneration: '2' }, { sessionGeneration: null },
      { permissionSources: [] }, { permissionSources: null }, { permissionSources: { alpha: 'nobody' } },
    ]) expect(() => normalizeConnectionRecord({ ...legacy, ...damage } as McpConnectionRecord), JSON.stringify(damage)).toThrow(/Invalid/);
  });
});

describe('in-memory connections', () => {
  let store: InMemorySpaceStore;
  afterEach(() => store.close());
  const input = { kind: 'oauth' as const, name: 'Claude', clientOrigin: 'https://claude.ai', clientLabel: 'Claude' };
  async function setup() {
    store = new InMemorySpaceStore();
    await store.createSpace(owner, { name: 'Alpha' });
    return vi.spyOn(store, 'appendAudit');
  }

  test('creates, edits, revokes and audits each change once', async () => {
    const audit = await setup();
    const created = await store.createConnection(owner, { ...input, spacePermissions: { alpha: 'write' } });
    const id = created.connectionId;
    expect(await store.listConnections(owner)).toEqual([created]);
    created.spacePermissions.alpha = 'admin';
    expect((await store.getConnection(owner, id))!.spacePermissions).toEqual({ alpha: 'worker+companion' });
    await store.updateConnectionGrants(owner, { connectionId: id, spacePermissions: { alpha: 'none' }, name: 'Helper', why: 'Close' });
    expect(await store.getConnection(owner, id)).toMatchObject({ name: 'Helper', spacePermissions: {} });
    expect(await store.revokeConnection(owner, id, 'Done')).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });
    await expect(store.updateConnectionGrants(owner, { connectionId: id, spacePermissions: {} })).rejects.toMatchObject({ status: 409 });
    expect(audit.mock.calls.map(([entry]) => [entry.action, entry.spaceId, entry.why])).toEqual([
      ['connection.create', '_global', 'Connect a new client'], ['connection.update_grants', '_global', 'Close'],
      ['connection.revoke', '_global', 'Done'],
    ]);
    const saved = await Promise.all(audit.mock.results.map(result => result.value));
    expect(saved[0]).toMatchObject({ serverSeen: { targetConnectionId: id, connectionId: 'viewer', spacePermissions: { alpha: 'worker+companion' } } });
  });

  test('describes each change when the owner gives no reason', async () => {
    const audit = await setup();
    const { connectionId } = await store.createConnection(owner, { ...input, spacePermissions: { alpha: 'read' } });
    const change = (edit: Omit<UpdateConnectionGrantsInput, 'connectionId'>) => store.updateConnectionGrants(owner, { connectionId, ...edit });
    await change({ spacePermissions: { alpha: 'write' } });
    await change({ spacePermissions: { alpha: 'write' }, trustedDirectAdd: { alpha: true }, why: ' ' });
    await change({ spacePermissions: { alpha: 'write' }, trustedDirectAdd: { alpha: false } });
    await store.revokeConnection(owner, connectionId, '  ');
    expect(audit.mock.calls.slice(1).map(([entry]) => entry.why)).toEqual([
      'Changed Claude: alpha read to worker+companion', 'Allowed direct adds in alpha', 'Stopped direct adds in alpha',
      'Revoked connection: Claude',
    ]);
  });

  test('refuses grants for spaces that do not exist and invalid reasons without changing anything', async () => {
    const audit = await setup();
    await expect(store.createConnection(owner, { ...input, spacePermissions: { future: 'read' } })).rejects.toMatchObject({ status: 400 });
    const { connectionId } = await store.createConnection(owner, { ...input, spacePermissions: {} });
    const rejected: Omit<UpdateConnectionGrantsInput, 'connectionId'>[] =
      [{ spacePermissions: { future: 'read' } }, { spacePermissions: { alpha: 'read' }, why: 'x'.repeat(2049) }];
    for (const change of rejected)
      await expect(store.updateConnectionGrants(owner, { connectionId, ...change })).rejects.toMatchObject({ status: 400 });
    await expect(store.revokeConnection(owner, connectionId, 'x'.repeat(2049))).rejects.toMatchObject({ status: 400 });
    expect(await store.getConnection(owner, connectionId)).toMatchObject({ status: 'active', spacePermissions: {} });
    expect(audit).toHaveBeenCalledTimes(1);
  });

  test('only the owning principal manages a connection, and a connection reads only itself', async () => {
    await setup();
    const { connectionId } = await store.createConnection(owner, { ...input, spacePermissions: { alpha: 'admin' } });
    const self: PrincipalContext = {
      ...owner, connectionId, allowedSpaces: ['alpha'], scopes: scopesForSpacePermission('admin'), spacePermissions: { alpha: 'admin' },
    };
    expect(await store.getConnection(self, connectionId)).toMatchObject({ connectionId });
    for (const attempt of [
      () => store.listConnections(self), () => store.getConnection(self, 'conn_other'),
      () => store.updateConnectionGrants(self, { connectionId, spacePermissions: {} }),
      () => store.revokeConnection(self, connectionId, 'No'), () => store.createConnection(self, { ...input, spacePermissions: {} }),
    ]) await expect(attempt()).rejects.toMatchObject({ status: 403 });
    for (const other of [{ ...owner, principalId: 'other' }, { ...owner, tenantId: 'other' }]) {
      expect(await store.listConnections(other)).toEqual([]);
      expect(await store.getConnection(other, connectionId)).toBeNull();
      await expect(store.revokeConnection(other, connectionId, 'No')).rejects.toMatchObject({ status: 404 });
    }
  });

  test('only connection changes and denials may be audited outside a space', async () => {
    await setup();
    const entry = {
      tenantId: 'tenant', principalId: 'owner', connectionId: 'viewer', why: 'Test', subjectIds: {}, outcome: 'ok' as const, serverSeen: {},
    };
    await expect(store.appendAudit({ ...entry, spaceId: '_global', action: 'connection.create' })).resolves.toMatchObject({ spaceId: '_global' });
    await expect(store.appendAudit({ ...entry, spaceId: 'missing', action: 'connection.create' })).rejects.toThrow(/not found/);
    await expect(store.appendAudit({ ...entry, spaceId: '_global', action: 'space.create' })).rejects.toThrow(/not found/);
  });
});
