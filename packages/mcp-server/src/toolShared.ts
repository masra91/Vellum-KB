import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { CallToolResult, Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  CommitConflictError, InvalidChangeQueryError,
  type AuditEntry,
  type ConnectionScope,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import { hasReservedKey, nonBlank, timestamp } from './validation.js';
import type { FileTokens } from './fileTokens.js';
import { commitConflictPayload, mcpErrorMessage, sanitizeErrorMessage } from './responses.js';
import { enforceMcpAccess } from './authTypes.js';
import { queueWorkType, type QueueOperation, type ToolOutcome, type VellumTelemetry } from './telemetry.js';
import type { VellumMcpToolName } from './mcpTools.js';

// Also validate arbitrary nested payloads on non-HTTP MCP transports.
export const PayloadSchema = z.preprocess((value, ctx) => {
  if (hasReservedKey(value)) ctx.addIssue({ code: 'custom', message: 'Reserved payload key' });
  return value;
}, z.record(z.string(), z.unknown()));

// Nested commit records must reject extra keys just like top-level tool arguments.
export function strict<Shape extends z.ZodRawShape>(fields: Shape) {
  return z.object(fields).strict('Remove unrecognized fields and use the parameters in the tool catalog.');
}

// Keep whitespace in evidence. Fresh instances preserve the SDK catalog:
// sharing the same Zod node within a tool would emit a $ref instead of its schema.
export const nonEmpty = (description: string) => z.string().min(1, 'Provide a non-empty string.').describe(description);
export const references = (description: string) => z.array(z.string().min(1)).describe(description);
export const optionalCount = (description: string) => z.number().int().min(0).optional().describe(description);
export const maxAttempts = () => z.number().int().min(1).max(20).optional()
  .describe('Set how many times this work item may be attempted, from 1 to 20.');

export interface ToolContext {
  store: SpaceStore;
  principal: PrincipalContext;
  transfers: FileTokens;
  maxBytes: number;
  spaceUrl(spaceId: string): string;
  /** Already isolated: recording never throws. */
  telemetry?: VellumTelemetry;
}

export function toolResult(data: unknown, isError = false): CallToolResult {
  const content = [{ type: 'text' as const, text: JSON.stringify(data) }];
  return isError ? { isError, content } : { content };
}

// Compile strict schemas once. Each registration binds only its own store, principal and file grants.
function toolInput<Shape extends z.ZodRawShape>(fields: Shape) {
  const spaceId = nonBlank('Use the ID of a space granted to this connection, such as notes or team-library. Omit it when the connection can reach exactly one space. kb_start lists the IDs.').optional();
  return strict({ spaceId, ...fields });
}
/** Arguments as a tool receives them, after the space has been resolved. */
type ToolArgs<Shape extends z.ZodRawShape> = z.output<ReturnType<typeof toolInput<Shape>>> & { spaceId: string };

export function toolFailure(err: unknown): CallToolResult {
  if (err instanceof CommitConflictError) return toolResult(commitConflictPayload(err), true);
  return toolResult({ error: mcpErrorMessage(err), code: failureStatus(err).errorCode }, true);
}

interface ToolStatus { outcome: ToolOutcome; errorCode: string }

// Classify without ever recording the message itself.
function failureStatus(err: unknown): ToolStatus {
  if (err instanceof InvalidChangeQueryError) return { outcome: 'error', errorCode: 'INVALID_INPUT' };
  if (err instanceof CommitConflictError) {
    return { outcome: 'conflict', errorCode: commitConflictPayload(err).code };
  }
  const message = err instanceof Error ? err.message : '';
  const outcome = /forbidden|not permitted|not allowed|denied/i.test(message) ? 'denied'
    : /conflict|^stale\b|\blease\b/i.test(message) ? 'conflict' : 'error';
  return { outcome, errorCode: 'TOOL_ERROR' };
}

/** Times one tool call. `call` reports a failed status by updating the object it receives. */
export async function observeTool(
  { telemetry }: ToolContext, tool: VellumMcpToolName, call: (status: ToolStatus) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const started = performance.now();
  const status: ToolStatus = { outcome: 'ok', errorCode: 'none' };
  try {
    return await call(status);
  } catch (err) {
    Object.assign(status, failureStatus(err));
    return toolFailure(err);
  } finally {
    telemetry?.recordToolCall({ tool, ...status, durationMs: performance.now() - started });
  }
}

/** Queue metrics for a tool. Callbacks may only return work types and counts, never content. */
export interface QueueObserver<Args> {
  operation: QueueOperation;
  workType?: (args: Args, data: any) => unknown;
  measure?: (data: any, telemetry: VellumTelemetry) => void;
}

async function observeQueue<Args>(
  { telemetry }: ToolContext, observer: QueueObserver<Args> | undefined, args: Args, run: () => Promise<unknown>,
): Promise<unknown> {
  if (!telemetry || !observer) return run();
  const { operation, workType, measure } = observer;
  const record = (outcome: 'ok' | 'empty' | 'conflict' | 'error', data?: unknown) => {
    try {
      telemetry.recordQueueOperation({ operation, outcome, workType: queueWorkType(workType?.(args, data)) });
      if (data !== undefined) measure?.(data, telemetry);
    } catch {
      // Telemetry never changes the tool result.
    }
  };
  let data: unknown;
  try {
    data = await run();
  } catch (err) {
    record(failureStatus(err).outcome === 'conflict' ? 'conflict' : 'error');
    throw err;
  }
  record((data as { claimed?: boolean } | null)?.claimed === false ? 'empty' : 'ok', data);
  return data;
}

export function withoutWhy(args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, 'why')) return args;
  const { why: _, ...rest } = args as Record<string, unknown>;
  return rest;
}

type ToolConfig = { title: string; description: string; inputSchema: z.AnyZodObject; annotations: ToolAnnotations };

export function describeTool(name: VellumMcpToolName, { inputSchema, ...config }: ToolConfig): Tool {
  return {
    name, ...config,
    inputSchema: toJsonSchemaCompat(inputSchema, { strictUnions: true, pipeStrategy: 'input' }) as Tool['inputSchema'],
  };
}

export function defineTool<Shape extends z.ZodRawShape>(
  name: VellumMcpToolName,
  requiredScopes: readonly ConnectionScope[],
  annotations: ToolAnnotations,
  { title, description, fields, run, subjects, queue, scopesForCall }: {
    title: string;
    description: string;
    fields: Shape;
    /** Discovery lists all modes. Authorize only the mode selected by this call. */
    scopesForCall?: (args: ToolArgs<Shape>) => readonly ConnectionScope[];
    run: (args: ToolArgs<Shape>, context: ToolContext) => Promise<unknown>;
    subjects?: (args: ToolArgs<Shape>) => AuditEntry['subjectIds'];
    queue?: QueueObserver<ToolArgs<Shape>>;
  },
) {
  const inputSchema = toolInput(fields);
  const config = { title, description, inputSchema, annotations };
  // Clients used to sending a reason often add one to reads. Drop it instead of failing the call.
  // The catalog still describes the strict schema, without `why`.
  const accepted = (annotations.readOnlyHint ? z.preprocess(withoutWhy, inputSchema) : inputSchema) as typeof inputSchema;
  const actionLabel = 'mcp:' + name;
  function register(server: McpServer, context: ToolContext) {
    server.registerTool(name, { ...config, inputSchema: accepted }, async (args) => observeTool(context, name, async (status) => {
      const input = args as ToolArgs<Shape>;
      const access = await enforceMcpAccess(context.store, context.principal, {
        actionLabel, requiredScopes: scopesForCall?.(input) ?? requiredScopes, spaceId: args.spaceId, subjectIds: subjects?.(input),
      });
      if (!access.ok) {
        status.outcome = access.code.startsWith('FORBIDDEN') ? 'denied' : 'error';
        status.errorCode = access.code;
        return toolResult({ error: sanitizeErrorMessage(access.error, access.error.length), code: access.code }, true);
      }
      const scoped = { ...input, spaceId: access.spaceId };
      return toolResult(await observeQueue(context, queue, scoped, () => run(scoped, context)));
    }));
  }
  return { register, definition: describeTool(name, config), requiredScopes };
}

export const READ = { readOnlyHint: true, openWorldHint: false };
export const HEARTBEAT = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const cursor = () => nonBlank('Copy the returned nextCursor unchanged and keep the same search or list filters.').max(512).optional();
export const pageLimit = () => z.number().int().min(1).max(200).optional().describe('Set the maximum number of results to return on this page, from 1 to 200.');
export const sinceTimestamp = () => timestamp('Include records from this ISO-8601 time onward, such as 2026-01-15T09:30:00Z.');
export const untilTimestamp = () => timestamp('Limit records to this ISO-8601 end time, such as 2026-01-16T09:30:00Z.');
export const workItemId = () => nonBlank('Use the ID of the work item to act on.');
export const leaseFields = () => ({
  workItemId: workItemId(),
  leaseToken: nonBlank('Copy the opaque value in workItem.leaseToken from the claim response.'),
});
export const sourceSubject = ({ sourceId }: { sourceId: string }) => ({ sourceId });
export const workSubject = ({ workItemId }: { workItemId: string }) => ({ workItemId });
