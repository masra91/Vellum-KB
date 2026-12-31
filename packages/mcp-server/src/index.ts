export {
  ALL_CONNECTION_SCOPES,
  createLocalDevAuthResolver,
  createStaticBearerAuthResolver,
  type AuthResolver,
} from './authTypes.js';

export {
  VELLUM_MCP_TOOL_NAMES,
  createVellumMcpServer,
  type VellumMcpToolName,
} from './mcpTools.js';

export { redactSensitiveText, sanitizeErrorMessage } from './responses.js';

export {
  createVellumHttpHandler,
  startVellumServer,
  type StartedVellumServer,
  type VellumServerOptions,
} from './httpServer.js';

export {
  NOOP_TELEMETRY,
  createVellumTelemetry,
  normalizeHttpRoute,
  type CommitItemKind,
  type HttpRequestRecord,
  type QueueDepthState,
  type QueueOperation,
  type QueueOperationRecord,
  type QueueOutcome,
  type ToolCallRecord,
  type ToolOutcome,
  type VellumTelemetry,
  type VellumTelemetryExporters,
  type VellumTelemetryOptions,
} from './telemetry.js';
