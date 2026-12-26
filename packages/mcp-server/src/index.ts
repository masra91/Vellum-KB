export {
  ALL_CONNECTION_SCOPES,
  DEFAULT_LOCAL_DEV_PRINCIPAL,
  createLocalDevAuthResolver,
  createStaticBearerAuthResolver,
  enforceAccess,
  hasAnyScope,
  isSpaceAllowed,
  type AccessCheckOptions,
  type AccessCheckResult,
  type AuthAuditInfo,
  type AuthResolution,
  type AuthResolver,
  type FederatedAuthProvider,
} from './authTypes.js';

export {
  VELLUM_MCP_TOOL_NAMES,
  createVellumMcpServer,
  redactSensitiveText,
  registerVellumMcpTools,
  sanitizeErrorMessage,
  sanitizeWorkItem,
  type VellumMcpToolName,
} from './mcpTools.js';

export {
  DEFAULT_MAX_BODY_BYTES,
  createVellumHttpHandler,
  startVellumServer,
  type StartedVellumServer,
  type VellumServerOptions,
} from './httpServer.js';
