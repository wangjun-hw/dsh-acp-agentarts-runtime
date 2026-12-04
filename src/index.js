/**
 * Public entry points for the DSH ACP ⇄ AgentArts runtime adapter.
 */

export { DshAcpAgent, parseInvocation, parsePromptBlocks } from './agent.js';
export { AcpClient, AcpError, splitArgs } from './acp-client.js';
export { PermissionBroker, normalizePermissionConfig } from './permission-broker.js';
export { SessionRegistry, samePath } from './sessions.js';
export { UpdateMapper } from './event-mapper.js';
export { createAgentArtsServer } from './server.js';
export { BROWSER_PATCH, TOKEN_STREAM_PATCH, loadConfigFromEnv, resolveConfig } from './config.js';
export {
  GatewayMcpResolver,
  describeMcpServers,
  extractGatewayTarget,
  mergeMcpServers,
  normalizeGatewayConfig,
  normalizeMcpServers,
} from './gateway-mcp.js';
export { AdapterError, InputError, SessionError } from './protocol.js';
export { createLogger } from './logger.js';
