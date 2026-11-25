#!/usr/bin/env node
/**
 * Probe which HTTP auth header the AgentArts gateway accepts.
 *
 * Usage:
 *   DSH_AGENTARTS_GATEWAY_API_KEY=... npm run example:probe -- <mcp-url>
 *   node examples/gateway-probe.mjs <mcp-url> --bearer <token>
 *   node examples/gateway-probe.mjs <mcp-url> --access <token>
 *
 * The key/token value is never printed; only the header name and response
 * status are shown. A 200 means that scheme reached the gateway; 401 means the
 * gateway rejected it.
 */

const args = process.argv.slice(2);
const url = args.find((arg) => /^https?:\/\//i.test(arg)) ?? process.env.DSH_AGENTARTS_GATEWAY_MCP_URL;
const apiKey = readOption('--key') ?? process.env.DSH_AGENTARTS_GATEWAY_API_KEY;
const bearer = readOption('--bearer') ?? process.env.DSH_AGENTARTS_GATEWAY_BEARER_TOKEN;
const access = readOption('--access') ?? process.env.DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN;

/**
 * @param {string} name
 * @returns {string | undefined}
 */
function readOption(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (url === undefined) {
  console.error('用法: npm run example:probe -- <mcp-url> [--key ...|--bearer ...|--access ...]');
  process.exitCode = 2;
} else {
  const attempts = [];
  if (apiKey) {
    attempts.push(
      ['Authorization: Bearer <apiKey>', { authorization: `Bearer ${apiKey}` }],
      ['x-api-key', { 'x-api-key': apiKey }],
      ['Authorization: <apiKey>', { authorization: apiKey }],
      ['X-Auth-Token: <apiKey>', { 'x-auth-token': apiKey }],
      ['workload-access-token: <apiKey>', { 'x-hw-agentgateway-workload-access-token': apiKey }],
      ['x-agentarts-api-key', { 'x-agentarts-api-key': apiKey }],
      ['query api_key', {}, 'api_key'],
    );
  }
  if (bearer) {
    attempts.push(['Bearer token', { authorization: `Bearer ${bearer}` }]);
  }
  if (access) {
    attempts.push(
      ['workload access token', { 'x-hw-agentgateway-workload-access-token': access }],
      ['X-Auth-Token (access)', { 'x-auth-token': access }],
    );
  }
  if (attempts.length === 0) {
    console.error('没有凭据：设置 DSH_AGENTARTS_GATEWAY_API_KEY，或传 --key/--bearer/--access。');
    process.exitCode = 2;
  } else {
    let anySuccess = false;
    for (const [label, headers, queryKey] of attempts) {
      const target =
        queryKey === undefined
          ? url
          : `${url}${url.includes('?') ? '&' : '?'}${queryKey}=${encodeURIComponent(apiKey ?? '')}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetch(target, {
          method: 'GET',
          headers: { ...headers, accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (response.ok) {
          console.log(`${label} => ${response.status} (SSE stream opened; auth accepted)`);
          anySuccess = true;
          controller.abort();
          break;
        }
        const body = await response.text();
        console.log(`${label} => ${response.status} ${body.slice(0, 120)}`);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.log(`${label} => ERR ${error?.message ?? error}`);
        }
      } finally {
        clearTimeout(timer);
      }
    }
    if (!anySuccess) {
      console.error(
        '\n全部失败：请确认这个 key/token 是网关 authorizer 配置里的凭据（不是控制面 AK/SK），并检查网关 authorizer_type。',
      );
      process.exitCode = 1;
    }
  }
}
