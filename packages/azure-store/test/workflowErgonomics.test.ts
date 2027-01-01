import { randomUUID } from 'node:crypto';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  DIRECTIVE_TARGET_REQUIRED, scopesForSpacePermission, type AddSourceInput, type AddSourceResult, type AuditQueryResult, type CommitWorkInput,
  type PrincipalContext, type SpaceStore,
} from '@vellum/core';
import { createStaticBearerAuthResolver, startVellumServer } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { connect, memoryStore } from './specs/harness.js';

const db = emulator();
const spaceId = 'desk';
const owner: PrincipalContext = {
  tenantId: 'ergonomics', principalId: 'owner', connectionId: 'viewer', displayName: 'Owner',
  authMethod: 'api_token', scopes: scopesForSpacePermission('admin'), allowedSpaces: [spaceId, 'other'], trustedDirectAdd: true,
};
const family = '👩‍👩‍👧‍👦';

describe.each([
  { name: 'memory', create: memoryStore },
  { name: 'Azurite', create: () => new AzureSpaceStore(db) },
])('everyday workflows on $name', ({ create }) => {
  async function desk() {
    const store: SpaceStore = create();
    await store.upsertSpace(privateSpace(owner, spaceId, 'Desk'));
    const head = async () => (await store.getSpace(owner.tenantId, spaceId))!.headSequence;
    const add = (input: Partial<AddSourceInput> = {}) =>
      store.addSource(owner, { spaceId, content: 'Gauge reading at nine.', autoEnqueueExtract: false, ...input });
    const lease = async () => {
      await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [], payload: { run: randomUUID() } });
      const { workItem } = (await store.claimWork(owner, { spaceId }))!;
      return { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken! };
    };
    return { store, head, add, lease };
  }
  async function served() {
    const d = await desk();
    const token = randomUUID();
    const server = await startVellumServer({ store: d.store, auth: createStaticBearerAuthResolver({ [token]: owner }) });
    onTestFinished(server.close);
    const client = await connect(server.url, 'Bearer ' + token);
    async function call(name: string, args: object) {
      const result = await client.callTool({ name, arguments: { spaceId, ...args } });
      return { isError: !!result.isError, text: (result.content as Array<{ text: string }>)[0]!.text };
    }
    async function tool<T>(name: string, args: object): Promise<T> {
      const { isError, text } = await call(name, args);
      expect(isError, text).toBe(false);
      return JSON.parse(text);
    }
    const rest = (path: string, body?: object) => fetch(server.url + '/api/spaces/' + spaceId + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    });
    return { ...d, call, tool, rest };
  }

  test.each([
    ['its first line', '\n  \r\nCall the harbor office\nabout berth 4', 'Call the harbor office'],
    ['a heading without its marks', '## **Berth 4** survey ##\nDetails', 'Berth 4 survey ##'],
    ['a list item without its bullet', '---\n- * Order new gauges', 'Order new gauges'],
    ['a reading with its sign', '-5 °C at dawn', '-5 °C at dawn'],
    ['only whole emoji when it is long', 'x'.repeat(70) + family + ' tail', 'x'.repeat(70) + '…'],
    ['a fallback when no line is readable', '***\n\u200b\n#', 'Untitled note'],
  ])('names an untitled note by %s', async (_label, content, title) => {
    const { store, add } = await desk();
    const { source, auditEntryId } = await add({ content });
    expect(source.title).toBe(title);
    expect(await store.getSource(owner, spaceId, source.id)).toMatchObject({ source: { title }, rawContent: content });
    const { entries } = await store.queryAudit(owner, { spaceId, action: 'kb.source.add' });
    expect(entries[0]).toMatchObject({ id: auditEntryId, why: 'Added note: ' + title });
  });

  test('keeps the title the caller wrote, and replays an untitled note under the same key', async () => {
    const { add, head } = await desk();
    expect((await add({ title: '# My own title' })).source.title).toBe('# My own title');
    expect((await add({ title: '  ' })).source.title).toBe('Gauge reading at nine.');
    const first = await add({ idempotencyKey: 'gauge' });
    const at = await head();
    expect(await add({ idempotencyKey: 'gauge' })).toEqual({ ...first, idempotentReplay: true });
    await expect(add({ idempotencyKey: 'gauge', title: 'Other' })).rejects.toThrow(/conflict/i);
    expect(await head()).toBe(at);
  });

  test('accepts untitled text over MCP and REST', async () => {
    const { tool, rest } = await served();
    const added = await tool<AddSourceResult>('kb_add_source', { content: '# Tide log\nHigh at nine.' });
    expect(added.source.title).toBe('Tide log');
    const named = await tool<AddSourceResult>('kb_add_source', { title: 'Chosen', content: '# Tide log' });
    expect(named.source.title).toBe('Chosen');
    const response = await rest('/sources', { content: '- Buoy five\nReported in.' });
    expect(response.status).toBe(201);
    expect(((await response.json()) as AddSourceResult).source.title).toBe('Buoy five');
  });

  test('retrying a failed job twice queues it once', async () => {
    const { store, head, lease } = await desk();
    const job = await lease();
    await expect(store.requeueDeadLetter(owner, spaceId, job.workItemId)).rejects.toThrow('Dead letter unavailable');
    await store.failWork(owner, { ...job, error: 'Parser offline', retryable: false });
    const first = await store.requeueDeadLetter(owner, spaceId, job.workItemId);
    expect(first).not.toHaveProperty('alreadyOpen');
    const at = await head();
    const again = await store.requeueDeadLetter(owner, spaceId, job.workItemId);
    expect(again).toMatchObject({ workItem: first.workItem, alreadyOpen: true });
    expect(await head()).toBe(at);
    expect((await store.getQueueStats(owner, spaceId)).queued).toBe(1);
    const { entries } = await store.queryAudit(owner, { spaceId, action: 'queue.requeue' });
    expect(entries.map(e => [e.outcome, e.why])).toEqual(expect.arrayContaining([
      ['idempotent_replay', 'Job already queued: ' + job.workItemId], ['ok', 'Retried job ' + job.workItemId],
    ]));
    const { workItem } = (await store.claimWork(owner, { spaceId }))!;
    expect(workItem.id).toBe(job.workItemId);
    await store.commitWork(owner, { ...job, leaseToken: workItem.leaseToken!, idempotencyKey: 'done', result: {} });
    await expect(store.requeueDeadLetter(owner, spaceId, job.workItemId)).rejects.toThrow('Dead letter unavailable');
    await expect(store.requeueDeadLetter(owner, spaceId, randomUUID())).rejects.toThrow(/Dead letter unavailable|Missing work/);
    await store.upsertSpace(privateSpace(owner, 'other', 'Other'));
    await expect(store.requeueDeadLetter(owner, 'other', job.workItemId)).rejects.toThrow(/Dead letter unavailable|Missing work/);
  });

  test('asks a clarification when no kind is given', async () => {
    const { store, tool } = await served();
    expect(await tool('kb_ask_question', { question: 'Which berth did you mean?' }))
      .toMatchObject({ status: 'created', review: { kind: 'clarification' } });
    expect(await store.askQuestion(owner, { spaceId, question: 'Who holds the gauge keys?' }))
      .toMatchObject({ status: 'created', review: { kind: 'clarification' } });
    expect(await tool('kb_ask_question', { kind: 'missing_info', question: 'When was the crane inspected?' }))
      .toMatchObject({ review: { kind: 'missing_info' } });
    await expect(store.askQuestion(owner, { spaceId, kind: 'directive' as never, question: 'Is this allowed?' }))
      .rejects.toThrow(/standalone question kind/);
  });

  test('checks a commit without a key, and refuses to save one without it', async () => {
    const { store, add, head, lease, call, tool } = await served();
    const { source } = await add();
    const job = await lease();
    const result = { entities: [{ id: 'gauge', name: 'Gauge', kind: 'instrument', derivedFrom: [source.id] }] };
    const at = await head();
    for (const preview of [
      await tool('queue_commit', { ...job, result, dryRun: true }),
      await store.commitWork(owner, { ...job, result, dryRun: true }),
    ]) expect(preview).toEqual({ dryRun: true, valid: true, problems: [], violatedCorrections: [] });
    expect(await store.commitWork(owner, { ...job, result, dryRun: true, idempotencyKey: ' ' }))
      .toMatchObject({ valid: false, problems: [{ field: 'idempotencyKey' }] });
    for (const extra of [{}, { dryRun: false }]) {
      const refused = await call('queue_commit', { ...job, result, ...extra });
      expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('idempotencyKey is required') });
      await expect(store.commitWork(owner, { ...job, result, ...extra } as CommitWorkInput)).rejects.toThrow(/idempotency key/i);
    }
    expect(await head()).toBe(at);
    expect(await store.getEntity(owner, spaceId, 'gauge')).toBeNull();
    await tool('queue_commit', { ...job, result, idempotencyKey: 'save' });
    expect(await store.getEntity(owner, spaceId, 'gauge')).not.toBeNull();
  });

  test('says what a directive can target when none is given', async () => {
    const { store, head, call } = await served();
    const directive = { kind: 'guidance' as const, summary: 'Prefer the harbor log', payload: {} };
    const at = await head();
    for (const target of [{}, { targetId: ' ' }]) {
      const refused = await call('kb_add_directive', { ...directive, ...target });
      expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Target a source, entity, claim, or link.') });
      await expect(store.addDirective(owner, { spaceId, ...directive, ...target } as never)).rejects.toThrow(DIRECTIVE_TARGET_REQUIRED);
    }
    expect(await head()).toBe(at);
  });

  test('pages through every change when reads are hidden', async () => {
    const { store, add, rest } = await served();
    const added: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      added.unshift((await add({ content: 'Reading ' + n })).auditEntryId);
      for (let i = 0; i < 3; i++) await store.search(owner, spaceId, 'reading');
      await store.listSources(owner, spaceId);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.queryAudit(owner, { spaceId, hideReads: true, limit: 2, cursor });
      expect(page.totalMatched).toBe(5);
      seen.push(...page.entries.map(entry => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect([...seen].sort()).toEqual([...added].sort());
    const response = await rest('/audit?hideReads=true&limit=50');
    expect(((await response.json()) as AuditQueryResult).entries.map(entry => entry.action)).toEqual(Array(5).fill('kb.source.add'));
    expect((await store.queryAudit(owner, { spaceId })).totalMatched).toBeGreaterThan(20);
    expect((await rest('/audit?hideReads=maybe')).status).toBe(400);
  });
});
