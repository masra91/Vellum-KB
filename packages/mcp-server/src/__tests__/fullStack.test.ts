/**
 * Full-stack integration test: wires REAL @vellum/core (InMemorySpaceStore + SQLite FTS5 +
 * seedSyntheticVault) into REAL @vellum/mcp-server (Streamable HTTP /mcp + Human Viewer REST /api/*).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  InMemorySpaceStore,
  seedSyntheticVault,
  DEFAULT_DEV_PRINCIPAL,
} from '@vellum/core';
import type { StartedVellumServer } from '../index.js';
import { startVellumServer, createLocalDevAuthResolver } from '../index.js';

describe('Full-stack integration (@vellum/core + @vellum/mcp-server)', () => {
  let started: StartedVellumServer;
  let baseUrl: string;
  let store: InMemorySpaceStore;

  beforeAll(async () => {
    store = new InMemorySpaceStore();
    await seedSyntheticVault(store);
    const auth = createLocalDevAuthResolver(DEFAULT_DEV_PRINCIPAL);
    started = await startVellumServer({
      store,
      auth,
      mode: 'local-synthetic',
      storageBackend: 'in-memory-fts5',
      port: 0,
      host: '127.0.0.1',
    });
    baseUrl = started.url;
  });

  afterAll(async () => {
    if (started) await started.close();
  });

  it('serves seeded synthetic vault across all Human Viewer REST endpoints', async () => {
    const spacesRes = await fetch(`${baseUrl}/api/spaces`);
    expect(spacesRes.status).toBe(200);
    const spacesData = (await spacesRes.json()) as { spaces: Array<{ spaceId: string }> };
    expect(spacesData.spaces.map((s) => s.spaceId)).toContain('personal-lab');
    expect(spacesData.spaces.map((s) => s.spaceId)).toContain('harbor-research');

    const overviewRes = await fetch(`${baseUrl}/api/spaces/personal-lab/overview`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      counts: { sources: number; entities: number; claims: number; openReviews: number };
      queue: { deadLetter: number };
    };
    expect(overview.counts.sources).toBeGreaterThanOrEqual(10);
    expect(overview.counts.entities).toBeGreaterThanOrEqual(16);
    expect(overview.counts.claims).toBeGreaterThanOrEqual(30);
    expect(overview.counts.openReviews).toBeGreaterThanOrEqual(4);
    expect(overview.queue.deadLetter).toBeGreaterThanOrEqual(1);

    const searchRes = await fetch(`${baseUrl}/api/spaces/personal-lab/search?q=ferry`);
    expect(searchRes.status).toBe(200);
    const search = (await searchRes.json()) as { hits: unknown[] };
    expect(search.hits.length).toBeGreaterThan(0);

    const graphRes = await fetch(`${baseUrl}/api/spaces/personal-lab/graph`);
    expect(graphRes.status).toBe(200);
    const graph = (await graphRes.json()) as { nodes: unknown[]; edges: unknown[] };
    expect(graph.nodes.length).toBeGreaterThanOrEqual(16);
    expect(graph.edges.length).toBeGreaterThanOrEqual(20);
  });

  it('executes end-to-end MCP ingest -> claim -> commit (quote checked) -> search -> audit_query via official SDK Client', async () => {
    const client = new Client({ name: 'vellum-fullstack-test', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      expect(tools.tools.length).toBe(19);

      // 1. Add a brand-new immutable source with autoEnqueueExtract
      const addRes = await client.callTool({
        name: 'kb_add_source',
        arguments: {
          spaceId: 'harbor-research',
          title: 'Drydock Ramp Inspection Note',
          content: 'Inspection confirmed Ramp 4 supports 42-ton battery swap trailers without shoring.',
          origin: 'field-notes://ramp-4',
          kind: 'note',
          sensitivity: 'internal',
          idempotencyKey: 'fullstack-ramp4-src',
          why: 'Recording full-stack integration test field observation',
          autoEnqueueExtract: true,
        },
      });
      expect(addRes.isError).toBeFalsy();
      const added = JSON.parse((addRes.content as Array<{ text: string }>)[0]!.text) as {
        source: { id: string };
        workItemId: string;
      };
      expect(added.source.id).toBeTruthy();
      expect(added.workItemId).toBeTruthy();

      // 2. Claim work on harbor-research
      let claimed: { workItem: { id: string; leaseToken: string; baseSequence: number; inputRefs: string[] } } | null = null;
      for (let i = 0; i < 5; i++) {
        const claimRes = await client.callTool({
          name: 'queue_claim',
          arguments: {
            spaceId: 'harbor-research',
            capabilities: ['extract_source'],
            leaseSeconds: 120,
            why: 'Full-stack worker polling for extract_source',
          },
        });
        expect(claimRes.isError).toBeFalsy();
        const body = JSON.parse((claimRes.content as Array<{ text: string }>)[0]!.text);
        if (body && body.workItem?.inputRefs?.includes(added.source.id)) {
          claimed = body;
          break;
        }
        // Release any pre-existing seeded item cleanly by failing retryable if encountered
        if (body?.workItem) {
          await client.callTool({
            name: 'queue_fail',
            arguments: {
              spaceId: 'harbor-research',
              workItemId: body.workItem.id,
              leaseToken: body.workItem.leaseToken,
              error: 'Skipped unrelated seeded item during targeted test',
              retryable: true,
              why: 'Targeting newly ingested source item',
            },
          });
        }
      }
      expect(claimed).not.toBeNull();

      // 3. Reject a fabricated quote deterministically
      const badCommit = await client.callTool({
        name: 'queue_commit',
        arguments: {
          spaceId: 'harbor-research',
          workItemId: claimed!.workItem.id,
          leaseToken: claimed!.workItem.leaseToken,
          idempotencyKey: 'bad-quote-commit',
          why: 'Attempt commit with fabricated quote',
          result: {
            entities: [
              {
                id: 'ent_ramp4_test',
                kind: 'place',
                name: 'Drydock Ramp 4',
                confidence: 0.95,
                derivedFrom: [added.source.id],
              },
            ],
            claims: [
              {
                subjectEntityId: 'ent_ramp4_test',
                statement: 'Ramp 4 holds 999 tons',
                status: 'fact',
                confidence: 0.9,
                quotes: [{ sourceId: added.source.id, quote: 'THIS QUOTE DOES NOT EXIST' }],
              },
            ],
          },
        },
      });
      expect(badCommit.isError).toBe(true);

      // 4. Commit with exact verbatim quote from the source
      const goodCommit = await client.callTool({
        name: 'queue_commit',
        arguments: {
          spaceId: 'harbor-research',
          workItemId: claimed!.workItem.id,
          leaseToken: claimed!.workItem.leaseToken,
          idempotencyKey: 'good-quote-commit',
          why: 'Committed verified Ramp 4 load capacity claim',
          result: {
            entities: [
              {
                id: 'ent_ramp4_test',
                kind: 'place',
                name: 'Drydock Ramp 4',
                summary: 'Marrow Bay drydock ramp rated for heavy battery swap trailers.',
                confidence: 0.95,
                derivedFrom: [added.source.id],
              },
            ],
            claims: [
              {
                subjectEntityId: 'ent_ramp4_test',
                statement: 'Ramp 4 supports 42-ton battery swap trailers without shoring.',
                status: 'fact',
                confidence: 0.95,
                quotes: [
                  {
                    sourceId: added.source.id,
                    quote: 'Ramp 4 supports 42-ton battery swap trailers without shoring.',
                  },
                ],
              },
            ],
          },
          agentMeta: { model: 'test-worker-model', effort: 'medium' },
        },
      });
      expect(goodCommit.isError).toBeFalsy();
      const committed = JSON.parse((goodCommit.content as Array<{ text: string }>)[0]!.text) as {
        savedEntityIds: string[];
        savedClaimIds: string[];
        auditEntryId: string;
      };
      expect(committed.savedEntityIds).toContain('ent_ramp4_test');
      expect(committed.savedClaimIds.length).toBe(1);

      // 5. Verify new claim is immediately searchable via FTS5
      const searchRes = await client.callTool({
        name: 'kb_search',
        arguments: {
          spaceId: 'harbor-research',
          query: '42-ton battery swap trailers',
          why: 'Verify newly committed claim is immediately indexed',
        },
      });
      expect(searchRes.isError).toBeFalsy();
      const searchBody = JSON.parse((searchRes.content as Array<{ text: string }>)[0]!.text) as {
        hits: Array<{ id: string; title: string }>;
      };
      expect(searchBody.hits.length).toBeGreaterThan(0);

      // 6. Verify mandatory append-only audit trail captured the commit and its "why"
      const auditRes = await client.callTool({
        name: 'audit_query',
        arguments: {
          spaceId: 'harbor-research',
          action: 'queue.commit',
          limit: 10,
        },
      });
      expect(auditRes.isError).toBeFalsy();
      const auditBody = JSON.parse((auditRes.content as Array<{ text: string }>)[0]!.text) as {
        entries: Array<{ id: string; why: string; agentClaimed?: { model?: string } }>;
      };
      const match = auditBody.entries.find((e) => e.id === committed.auditEntryId);
      expect(match).toBeDefined();
      expect(match!.why).toContain('Ramp 4 load capacity');
      expect(match!.agentClaimed?.model).toBe('test-worker-model');
    } finally {
      await client.close();
    }
  });
});
