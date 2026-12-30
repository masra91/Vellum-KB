import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { CallToolResult, Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  CommitConflictError,
  type AuditEntry,
  type ConnectionScope,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import { hasReservedKey, nonBlank, timestamp, whySchema } from './validation.js';
import type { FileTokens } from './fileTokens.js';
import { commitConflictPayload, mcpErrorMessage, sanitizeErrorMessage } from './responses.js';
import { enforceMcpAccess } from './authTypes.js';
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
export const confidence = () => z.number().min(0).max(1).describe('Rate your confidence from 0 to 1.');
export const optionalCount = (description: string) => z.number().int().min(0).optional().describe(description);
export const maxAttempts = () => z.number().int().min(1).max(20).optional()
  .describe('Set how many times this work item may be attempted, from 1 to 20.');
export const optionalWhy = () => whySchema().optional();

export interface ToolContext {
  store: SpaceStore;
  principal: PrincipalContext;
  transfers: FileTokens;
  maxBytes: number;
  spaceUrl(spaceId: string): string;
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
  return toolResult({ error: mcpErrorMessage(err), code: 'TOOL_ERROR' }, true);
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
  { title, description, fields, run, subjects }: {
    title: string;
    description: string;
    fields: Shape;
    run: (args: ToolArgs<Shape>, context: ToolContext) => Promise<unknown>;
    subjects?: (args: ToolArgs<Shape>) => AuditEntry['subjectIds'];
  },
) {
  const config = { title, description, inputSchema: toolInput(fields), annotations };
  const actionLabel = 'mcp:' + name;
  function register(server: McpServer, context: ToolContext) {
    server.registerTool(name, config, async (args) => {
      try {
        const input = args as ToolArgs<Shape>;
        const access = await enforceMcpAccess(context.store, context.principal, {
          actionLabel, requiredScopes, spaceId: args.spaceId, subjectIds: subjects?.(input),
        });
        if (!access.ok) {
          return toolResult({ error: sanitizeErrorMessage(access.error, access.error.length), code: access.code }, true);
        }
        return toolResult(await run({ ...input, spaceId: access.spaceId }, context));
      } catch (err) {
        return toolFailure(err);
      }
    });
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
