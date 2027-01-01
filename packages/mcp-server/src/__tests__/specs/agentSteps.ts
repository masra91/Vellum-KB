import { InMemorySpaceStore } from '@vellum/core';
import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { expect, onTestFinished } from 'vitest';
import { bindFeature } from '../../../../../specs/behavior/gherkin.js';
import { AzureSpaceStore } from '../../../../azure-store/src/azureSpaceStore.js';
import { VELLUM_MCP_TOOL_NAMES } from '../../index.js';
import { base, otherSpace, principals, seedSurvey, spaceId, why } from '../securityFixture.js';
import { startWhyContract } from '../whyContract.js';
import { clients, createWorld, connectAgent, agentCall, sourceInput } from './contractWorld.js';

type Bind = Parameters<Parameters<typeof bindFeature<ReturnType<typeof createWorld>>>[1]>[0];

export function bindAgentSteps(bind: Bind) {
  bind('the service hosts a private library', async w => {
    await w.start();
    for (const id of [spaceId, otherSpace]) {
      const library = (await w.lab.store.getSpace(principals.alpha.tenantId, id))!;
      await w.lab.store.upsertSpace({ ...library, visibility: 'private' });
    }
  });
  bind('an agent can use every capability on the {backend} library store', async (w, _, backend) => {
    const memory = backend === 'in-memory' ? new InMemorySpaceStore() : undefined;
    if (memory) onTestFinished(() => memory.close());
    w.contract = await startWhyContract(memory ?? new AzureSpaceStore(clients));
  });
  bind('reads leave a reason out of their schemas and only undoing a commit requires one', w => w.contract!.checkSchemas());
  bind('every read succeeds without a reason and is recorded in the audit trail', w => w.contract!.checkReadsAreAudited());
  bind('a reason volunteered on a read is ignored', w => w.contract!.checkReadsAreAudited({ why: 'Volunteer a reason' }));
  bind('every other write accepts an optional reason and records what happened without one', w => w.contract!.checkWritesTakeOptionalWhy());
  bind('undoing a commit without a reason is refused before it reaches the library', w => w.contract!.checkUndoRequiresWhy());
  bind('the agent requests the MCP tool catalog', async w => {
    if (w.contract) return w.contract.listTools();
    w.response = await w.lab.request('alpha', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  });
  bind('exactly the 27 advertised library capabilities are available', async w => {
    expect(w.response!.status).toBe(200);
    const { result } = await w.response!.json() as { result: ListToolsResult };
    expect(result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...VELLUM_MCP_TOOL_NAMES].sort());
    expect(result.tools).toHaveLength(27);
    for (const tool of result.tools) expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
  });
  const large = Buffer.alloc(512 * 1024 + 1, 'a');
  let link: { uploadUrl: string; headers: Record<string, string>; fields: Record<string, string> };
  bind('the agent adds a file too large to send inline', async w => {
    link = await w.lab.invoke('alpha', 'kb_add_source', {
      byteLength: large.length, originalFilename: 'survey.txt', mimeType: 'text/plain', why,
    });
  });
  bind('it receives an upload link and nothing is stored yet', async w => {
    expect(link).toMatchObject({ uploadRequired: true, uploadUrl: w.lab.url + base + '/files' });
    expect((await w.lab.store.listSources(principals.alpha, spaceId)).sources).toEqual([]);
  });
  bind('the agent posts the file to that link', async w => {
    const form = new FormData();
    for (const [name, value] of Object.entries(link.fields)) form.append(name, value);
    form.append('file', new Blob([large], { type: 'text/plain' }), 'survey.txt');
    w.response = await fetch(link.uploadUrl, { method: 'POST', headers: link.headers, body: form });
  });
  bind('the file is stored as a source', async w => {
    expect(w.response!.status).toBe(201);
    expect((await w.lab.store.listSources(principals.alpha, spaceId)).sources)
      .toMatchObject([{ originalFilename: 'survey.txt', byteLength: large.length }]);
  });
  bind('the library holds several sources', async w => {
    for (const marker of ['one', 'two', 'three']) await seedSurvey(w.lab.store, principals.alpha, marker);
  });
  bind('a read-only agent browses the sources one page at a time without naming a space', async w => {
    await connectAgent(w, principals.reader);
    let cursor: string | undefined;
    do {
      const { data } = await agentCall(w, 'kb_browse', { target: 'sources', limit: 2, cursor });
      cursor = data.nextCursor;
    } while (cursor);
  });
  bind('every source is listed exactly once without its text', w => {
    const items = w.toolReplies.flatMap(reply => reply.data.items);
    expect(items.map(item => item.title).sort()).toEqual(['Survey one', 'Survey three', 'Survey two']);
    expect(new Set(items.map(item => item.id)).size).toBe(3);
    for (const { text } of w.toolReplies) expect(text).not.toContain('Data only');
  });
  bind('the browsing is recorded in the audit trail', async w => {
    const { entries } = await w.lab.store.queryAudit(principals.alpha, { spaceId, text: 'Browse space contents' });
    expect(entries).toHaveLength(2);
  });
  bind('the agent browses a space outside its grant', async w => {
    await agentCall(w, 'kb_browse', { target: 'sources', spaceId: otherSpace });
  });
  bind('the browse is refused', w => {
    expect(w.toolReplies.at(-1)!.data.code).toBe('FORBIDDEN_SPACE');
  });
  bind('an agent has the worker role in one library and the companion role in another', async w => {
    await connectAgent(w, {
      ...principals.alpha, allowedSpaces: [spaceId, otherSpace],
      spacePermissions: { [spaceId]: 'worker', [otherSpace]: 'companion' },
    });
  });
  bind('the agent requests its tool list', async w => { w.toolCatalog = (await w.agent!.listTools()).tools; });
  bind('the list contains both role sets and omits owner-only capabilities', w => {
    expect(w.toolCatalog.map(tool => tool.name)).toEqual(
      VELLUM_MCP_TOOL_NAMES.filter(name => name !== 'audit_query' && name !== 'queue_requeue_dead_letter' && name !== 'queue_undo_commit'),
    );
  });
  bind('each role can be used only in the library that granted it', async w => {
    const claim = (spaceId: string) => agentCall(w, 'queue_claim', { spaceId, capabilities: ['custom'], why });
    const add = (spaceId: string) => agentCall(w, 'kb_add_source', { spaceId, ...sourceInput });
    expect((await claim(spaceId)).data).toMatchObject({ claimed: false });
    expect((await claim(otherSpace)).data.code).toBe('FORBIDDEN_SCOPE');
    expect((await add(spaceId)).data.code).toBe('FORBIDDEN_SCOPE');
    expect((await add(otherSpace)).data.source.spaceId).toBe(otherSpace);
  });
}
