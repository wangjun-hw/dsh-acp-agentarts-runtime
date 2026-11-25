#!/usr/bin/env node
/**
 * Resolve the configured AgentArts Gateway MCP target and print the ACP MCP
 * server entry that would be mounted into the DSH session.
 *
 * This does not start the runtime or a DSH process. It is a quick way to
 * validate `DSH_AGENTARTS_GATEWAY_*` credentials and target selection:
 *
 *   export DSH_AGENTARTS_GATEWAY_MCP_URL='https://gateway.example.com/mcp'
 *   export DSH_AGENTARTS_GATEWAY_API_KEY='...'
 *   node examples/gateway-target.mjs
 *
 *   # or resolve through the control plane
 *   export HUAWEICLOUD_SDK_AK='...'
 *   export HUAWEICLOUD_SDK_SK='...'
 *   export DSH_AGENTARTS_GATEWAY_ID='gw-...'
 *   export DSH_AGENTARTS_GATEWAY_TARGET_NAME='tools'
 *   node examples/gateway-target.mjs
 */

import { loadConfigFromEnv } from '../src/config.js';
import { GatewayMcpResolver, describeMcpServers } from '../src/gateway-mcp.js';
import { createLogger } from '../src/logger.js';

const config = loadConfigFromEnv();
const resolver = new GatewayMcpResolver(config.gateway, {
  logger: createLogger({ level: 'info', scope: 'gateway-check' }),
});

try {
  const resolved = await resolver.resolve();
  if (resolved === null) {
    console.error('未配置 AgentArts 网关 MCP：请设置 DSH_AGENTARTS_GATEWAY_MCP_URL 或 DSH_AGENTARTS_GATEWAY_ID。');
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify(
        {
          server: describeMcpServers([resolved.server])[0],
          gateway: resolved.meta,
        },
        null,
        2,
      ),
    );
  }
} catch (error) {
  // Print the actionable fields, including the redacted target shape.
  console.error(
    JSON.stringify(
      {
        error: {
          code: error?.code ?? 'gateway_check_failed',
          message: error?.message ?? String(error),
          data: error?.data,
        },
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
}
