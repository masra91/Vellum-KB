import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import type { AuditAction, AuditEntry, PrincipalContext, SpaceStore } from '@vellum/core';
import { expect, onTestFinished } from 'vitest';
import { createStaticBearerAuthResolver, startVellumServer, VELLUM_MCP_TOOL_NAMES, type VellumMcpToolName } from '../index.js';
import { principals, since, spaceId } from './securityFixture.js';

/** The catalog-wide rule: only writes take a caller's `why`, and every read is still audited. */
const READS = [
  'kb_start', 'kb_browse', 'kb_search', 'kb_evidence', 'kb_get_entity', 'kb_entity_page', 'kb_get_connections', 'kb_get_source_passage',
  'kb_get_source_file_ref', 'kb_list_changes', 'kb_check_citations', 'kb_list_reviews', 'queue_status', 'audit_query',
] as const satisfies readonly VellumMcpToolName[];
const WRITES = [
  'kb_add_source', 'kb_request_upload', 'kb_add_directive', 'kb_ask_question', 'kb_claim_question', 'kb_resolve_review',
  'queue_enqueue', 'queue_claim', 'queue_heartbeat', 'queue_commit', 'queue_fail', 'queue_requeue_dead_letter', 'queue_undo_commit',
] as const satisfies readonly VellumMcpToolName[];

type Args = Record<string, unknown>;
type Read = { args: Args; action: AuditAction; subject?: AuditEntry['subjectIds'] };

export async function startWhyContract(store: SpaceStore) {
  const agent: PrincipalContext = { ...principals.alpha, tenantId: 't_why', connectionId: 'contract-agent' };
  // Reads the trail under its own connection, so its own audit entries never count for the agent.
  const observer: PrincipalContext = { ...agent, connectionId: 'contract-observer' };
  await store.upsertSpace({
    tenantId: agent.tenantId, spaceId, name: spaceId, ownerId: agent.principalId, visibility: 'private',
    members: [{ principalId: agent.principalId, role: 'owner', addedAt: since, addedBy: agent.principalId }],
    headSequence: 0, indexSequence: 0, createdAt: since, updatedAt: since,
  });

  const why = 'Seed the contract records';
  const quote = 'The north marker stands beside the ford.';
  const { source } = await store.addSource(observer, {
    spaceId, title: 'Survey', content: quote, why, autoEnqueueExtract: false,
  });
  const { source: file } = await store.addFileSource!(observer, {
    spaceId, filename: 'notes.txt', mimeType: 'text/plain', bytes: Buffer.from(quote), why, autoEnqueue: false,
  });
  await store.enqueueWork(observer, { spaceId, type: 'custom', inputRefs: [source.id], why });
  const { workItem } = (await store.claimWork(observer, { spaceId, why }))!;
  await store.commitWork(observer, {
    spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: 'seed', why,
    result: { entities: [{ id: 'marker', kind: 'place', name: 'North marker', derivedFrom: [source.id] }] },
  });

  const token = randomUUID();
  const server = await startVellumServer({
    mode: 'synthetic', store, auth: createStaticBearerAuthResolver({ [token]: agent }),
  });
  onTestFinished(server.close);
  const client = new Client({ name: 'why-contract', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
  }));
  onTestFinished(() => client.close());

  const call = async (name: VellumMcpToolName, args: Args) => {
    const result = await client.callTool({ name, arguments: name === 'kb_start' ? args : { spaceId, ...args } });
    const [content] = result.content as Array<{ text: string }>;
    return { isError: Boolean(result.isError), text: content!.text };
  };
  const trail = async () => (await store.queryAudit(observer, { spaceId, limit: 500 })).entries
    .filter(entry => entry.connectionId === agent.connectionId);

  const sourceId = source.id;
  const reads: Record<(typeof READS)[number], Read> = {
    kb_browse: { args: { target: 'sources' }, action: 'kb.changes.read' },
    kb_start: { args: {}, action: 'kb.changes.read' },
    kb_search: { args: { query: 'marker' }, action: 'kb.search' },
    kb_evidence: { args: { query: 'marker' }, action: 'kb.evidence' },
    kb_entity_page: { args: { entityId: 'marker' }, action: 'kb.entity.read', subject: { entityId: 'marker' } },
    kb_get_entity: { args: { entityIdOrName: 'marker' }, action: 'kb.entity.read', subject: { entityId: 'marker' } },
    kb_get_connections: { args: { entityId: 'marker' }, action: 'kb.connections.read', subject: { entityId: 'marker' } },
    kb_get_source_passage: { args: { sourceId }, action: 'kb.source.read_passage', subject: { sourceId } },
    kb_get_source_file_ref: { args: { sourceId: file.id }, action: 'kb.source.file_ref', subject: { sourceId: file.id } },
    kb_list_changes: { args: { since }, action: 'kb.changes.read' },
    kb_check_citations: { args: { citations: [{ sourceId, quote }] }, action: 'kb.citations.check' },
    kb_list_reviews: { args: {}, action: 'kb.changes.read' },
    queue_status: { args: {}, action: 'kb.changes.read' },
    audit_query: { args: {}, action: 'audit.query' },
  };
  const lease = { workItemId: 'absent', leaseToken: 'absent' };
  // Valid apart from the missing reason, so a refusal can only be about `why`.
  const writes: Record<(typeof WRITES)[number], Args> = {
    kb_add_source: { title: 'Another survey', content: 'Text' },
    kb_request_upload: {},
    kb_add_directive: { kind: 'guidance', targetId: sourceId, summary: 'Keep the spelling' },
    kb_ask_question: { kind: 'clarification', question: 'Which bank is the north marker on?' },
    kb_claim_question: { reviewId: 'absent' },
    kb_resolve_review: { reviewId: 'absent', optionId: 'accept' },
    queue_enqueue: { type: 'custom', inputRefs: [] },
    queue_claim: {},
    queue_heartbeat: lease,
    queue_commit: { ...lease, idempotencyKey: 'absent', result: {} },
    queue_fail: { ...lease, error: 'Unavailable', retryable: true },
    queue_undo_commit: { workItemId: 'absent' },
    queue_requeue_dead_letter: { workItemId: 'absent' },
  };

  let catalog: ListToolsResult['tools'] = [];
  return {
    async listTools() { catalog = (await client.listTools()).tools; },
    checkSchemas() {
      expect([...READS, ...WRITES].sort()).toEqual([...VELLUM_MCP_TOOL_NAMES].sort());
      const names = (readOnly: boolean) => catalog
        .filter(tool => tool.annotations?.readOnlyHint === readOnly).map(tool => tool.name).sort();
      expect(names(true)).toEqual([...READS].sort());
      expect(names(false)).toEqual([...WRITES].sort());
      for (const { name, inputSchema, annotations } of catalog) {
        if (annotations?.readOnlyHint) expect(inputSchema.properties ?? {}, name).not.toHaveProperty('why');
        else expect(inputSchema.required, name).toContain('why');
      }
    },
    async checkReadsAreAudited() {
      for (const name of READS) {
        const { args, action, subject } = reads[name];
        const seen = new Set((await trail()).map(entry => entry.id));
        const reply = await call(name, args);
        expect(reply.isError, name + ': ' + reply.text).toBe(false);
        const added = (await trail()).filter(entry => !seen.has(entry.id));
        expect(added.map(entry => entry.outcome), name).not.toContain('rejected');
        const entry = added.find(candidate => candidate.action === action);
        expect(entry, name).toMatchObject({
          principalId: agent.principalId, connectionId: agent.connectionId, outcome: 'ok',
          subjectIds: subject ?? {},
        });
        expect(entry!.why.trim(), name).not.toBe('');
        expect(Date.parse(entry!.ts), name).not.toBeNaN();
      }
    },
    async checkReadsRefuseWhy() {
      const before = await trail();
      for (const name of READS) {
        const reply = await call(name, { ...reads[name].args, why: 'Volunteer a reason' });
        expect(reply.isError, name).toBe(true);
        expect(reply.text, name).toContain('Input validation error');
        expect(reply.text, name).toContain('Remove unrecognized fields');
      }
      expect(await trail()).toEqual(before);
    },
    async checkWritesRequireWhy() {
      const before = await trail();
      for (const name of WRITES) {
        for (const extra of [{}, { why: '   ' }]) {
          const reply = await call(name, { ...writes[name], ...extra });
          expect(reply.isError, name).toBe(true);
          expect(reply.text, name).toContain('Input validation error');
          expect(reply.text, name).toContain('why');
        }
      }
      expect(await trail()).toEqual(before);
      // The same arguments pass the schema once they carry a reason.
      for (const name of WRITES) {
        const reply = await call(name, { ...writes[name], why: 'Exercise the write contract' });
        expect(reply.text, name).not.toContain('Input validation error');
      }
    },
  };
}
