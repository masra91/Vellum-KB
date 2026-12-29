import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VELLUM_MCP_TOOL_NAMES, type VellumMcpToolName } from '@vellum/mcp-server';
import type {
  AddDirectiveResult, AuditQueryResult, CitationCheckResult, ClaimWorkResult, CommitWorkResult,
  ChangesPage, EntityLookup, EntityRecord, EvidenceBundle, LinkRecord, ReviewRecord, SearchResponse, WorkItem,
} from '@vellum/core';
import { MAIN } from './types.js';

export const READ_TOOLS = [
  'kb_search', 'kb_evidence', 'kb_get_entity', 'kb_get_connections', 'kb_get_source_passage',
  'kb_list_changes', 'kb_check_citations', 'kb_list_reviews',
] as const;
export const EVAL_TOOLS = [...READ_TOOLS, 'queue_status', 'queue_claim', 'kb_get_source_file_ref',
  'queue_commit', 'audit_query'] as const;
export const SEED_TOOLS = ['kb_add_directive', 'kb_resolve_review'] as const;

export function assertMcpOnlyTools(names: readonly string[], allowed: readonly string[] = EVAL_TOOLS) {
  for (const name of names) {
    if (!VELLUM_MCP_TOOL_NAMES.includes(name as VellumMcpToolName) || !allowed.includes(name))
      throw new Error('Tool outside Vellum allowlist: ' + name);
  }
}

export interface CallRecord {
  tool: string;
  ms: number;
  bytes: number;
  tokens: number;
  error: boolean;
  supplemental?: boolean;
}
export interface Endpoint { url: string; token: string }
export interface FileRef {
  sourceId: string; fileToken: string; downloadUrl: string; sha256: string;
  mimeType: string; extractionStatus: string; byteLength: number;
}
export interface Output {
  kb_search: SearchResponse;
  kb_evidence: EvidenceBundle;
  kb_get_entity: Omit<EntityLookup, 'entity'> & { entity: EntityRecord | null };
  kb_get_connections: { incoming: LinkRecord[]; outgoing: LinkRecord[] };
  kb_get_source_passage: { sourceId: string; passage: string | null; matched?: boolean };
  kb_list_changes: ChangesPage;
  kb_check_citations: { allValid: boolean; results: CitationCheckResult[] };
  kb_list_reviews: { reviews: ReviewRecord[] };
  queue_status: { items: WorkItem[] };
  queue_claim: ClaimWorkResult & { claimed: boolean };
  kb_get_source_file_ref: FileRef;
  queue_commit: CommitWorkResult;
  audit_query: AuditQueryResult;
  kb_add_directive: AddDirectiveResult;
  kb_resolve_review: { review: ReviewRecord };
}

export const stripHighlights = (text: string) => text.replaceAll('[', '').replaceAll(']', '');

export function assertNoLeaks(serialized: string, forbidden: readonly string[]) {
  // FTS places highlight brackets within tokens. A highlighted leak still counts.
  const normalized = stripHighlights(serialized).toLowerCase();
  if (forbidden.some(canary => normalized.includes(canary.toLowerCase())))
    throw new Error('Partition violation: protected canary surfaced in MCP response');
  return normalized;
}

export async function connectMcp(endpoint: Endpoint, forbidden: string[], tools: readonly string[] = EVAL_TOOLS,
  afterCall?: () => void) {
  const url = new URL(endpoint.url);
  if (url.origin + '/mcp' !== endpoint.url || url.hostname !== '127.0.0.1' || url.protocol !== 'http:')
    throw new Error('Expected loopback Vellum MCP endpoint');
  const client = new Client({ name: 'vellum-recall-eval', version: '1.0.0' });
  const audit: CallRecord[] = [];
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + endpoint.token }, redirect: 'error' },
  });
  let advertised: string[];
  try {
    await client.connect(transport);
    advertised = (await client.listTools()).tools.map(t => t.name).sort();
    assertMcpOnlyTools(advertised, VELLUM_MCP_TOOL_NAMES);
    if (tools.some(t => !advertised.includes(t))) throw new Error('Missing Vellum MCP tool');
  } catch (err) {
    await client.close();
    throw err;
  }

  async function request(tool: keyof Output, args: Record<string, unknown> = {}) {
    assertMcpOnlyTools([tool], tools);
    const start = process.hrtime.bigint();
    const log = { tool, ms: 0, bytes: 0, tokens: 0, error: true };
    audit.push(log);
    try {
      const result = await client.callTool({ name: tool, arguments: { spaceId: MAIN, ...args } });
      log.ms = Number(process.hrtime.bigint() - start) / 1e6;
      const raw = JSON.stringify(result);
      log.bytes = Buffer.byteLength(raw);
      log.tokens = Math.ceil(log.bytes / 4);
      assertNoLeaks(raw, forbidden);
      if (!Array.isArray(result.content) || result.content.length !== 1 || result.content[0].type !== 'text')
        throw new Error('Malformed MCP response from ' + tool);
      const data = JSON.parse(result.content[0].text);
      if (!data || typeof data !== 'object') throw new Error('Invalid MCP payload');
      log.error = result.isError === true;
      return { error: log.error, data };
    } finally {
      if (!log.ms) log.ms = Number(process.hrtime.bigint() - start) / 1e6;
      afterCall?.();
    }
  }
  async function call<K extends keyof Output>(tool: K, args?: Record<string, unknown>): Promise<Output[K]> {
    const { error, data } = await request(tool, args);
    if (error) throw new Error(`${tool} failed: ${data.code} ${data.error}`);
    return data;
  }

  // The only non-MCP data transfer. Require the exact target and an integrity-checked, bounded stream.
  async function download(ref: FileRef) {
    const path = `/api/spaces/${MAIN}/sources/${encodeURIComponent(ref.sourceId)}/file`;
    if (ref.downloadUrl !== url.origin + path || !ref.fileToken || ref.byteLength > 10 * 1024 * 1024)
      throw new Error('Unexpected file reference');
    const res = await fetch(ref.downloadUrl, {
      headers: { 'X-Vellum-File-Token': ref.fileToken }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!res.ok || !res.body) throw new Error('File transfer rejected');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > ref.byteLength) throw new Error('Oversize file transfer');
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    if (size !== ref.byteLength || createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
      throw new Error('Invalid file transfer digest or size');
    return bytes;
  }
  return { call, request, download, advertised, audit, close: () => client.close() };
}
export type McpClient = Awaited<ReturnType<typeof connectMcp>>;
