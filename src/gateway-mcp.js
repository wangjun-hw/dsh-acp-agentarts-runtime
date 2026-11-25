/**
 * AgentArts Gateway MCP target integration.
 *
 * AgentArts Gateway fronts MCP servers ("targets"). DSH can mount its own MCP
 * servers per ACP session, so the adapter translates a gateway target into a
 * standard ACP `McpServer` entry:
 *
 * ```json
 * { "name": "agentarts-gateway", "type": "http", "url": "https://.../mcp",
 *   "headers": [{ "name": "x-api-key", "value": "..." }] }
 * ```
 *
 * Two sources are supported:
 *
 * 1. `mcpUrl` — the MCP endpoint to connect to (recommended; this is the URL
 *    the gateway/console exposes to clients).
 * 2. `gatewayId` + `targetId` / `targetName` — resolve the target through the
 *    AgentArts control plane with `GatewayClient` and use the target's
 *    advertised `mcp_server.endpoint`.
 *
 * DSH's ACP bridge supports Streamable HTTP MCP (`type: "http"`), not SSE or
 * ACP transports, so `type: "sse"` is rejected with an actionable error.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GatewayClient } from '@huaweicloud/agentarts-sdk';

import { AdapterError, InputError } from './protocol.js';

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DEFAULT_GATEWAY_NAME = 'agentarts-gateway';
/** stdio bridge for legacy SSE MCP targets. */
export const SSE_BRIDGE_PATH = fileURLToPath(
  new URL('../dsh-plugin/mcp-sse-bridge.mjs', import.meta.url),
);

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {Array<{ name: string, value: string }>}
 */
function headerInputToEntries(value, field) {
  if (value === undefined || value === null) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      if (
        entry === null ||
        typeof entry !== 'object' ||
        typeof entry.name !== 'string' ||
        typeof entry.value !== 'string'
      ) {
        throw new InputError(`${field}[${index}] 必须是 {name, value} 头对象`);
      }
      return { name: entry.name, value: entry.value };
    });
  }
  if (typeof value === 'object') {
    return Object.entries(value).map(([name, headerValue]) => ({
      name,
      value: String(headerValue),
    }));
  }
  throw new InputError(`${field} 必须是对象或 {name, value} 数组`);
}

/**
 * @param {Array<{ name: string, value: string }>} entries
 * @param {string} field
 * @returns {Array<{ name: string, value: string }>}
 */
function validateHeaders(entries, field) {
  const seen = new Set();
  for (const entry of entries) {
    if (!HEADER_NAME.test(entry.name)) {
      throw new InputError(`${field} 包含非法头名: ${entry.name}`);
    }
    if (/[\r\n\u0000]/.test(entry.value)) {
      throw new InputError(`${field}.${entry.name} 包含非法字符`);
    }
    const key = entry.name.toLowerCase();
    if (seen.has(key)) {
      throw new InputError(`${field} 包含重复头: ${entry.name}`);
    }
    seen.add(key);
  }
  return entries;
}

/**
 * Normalize headers from either an object or ACP's `{name, value}` array.
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {Array<{ name: string, value: string }>}
 */
export function normalizeHeaderEntries(value, field = 'headers') {
  return validateHeaders(headerInputToEntries(value, field), field);
}

/**
 * Merge header lists; later entries replace earlier ones case-insensitively.
 *
 * @param {Array<{ name: string, value: string }>} base
 * @param {Array<{ name: string, value: string }>} override
 * @returns {Array<{ name: string, value: string }>}
 */
export function mergeHeaderEntries(base, override) {
  /** @type {Map<string, { name: string, value: string }>} */
  const merged = new Map();
  for (const entry of [...base, ...override]) {
    merged.set(entry.name.toLowerCase(), entry);
  }
  return [...merged.values()];
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {Array<{ name: string, value: string }>}
 */
export function normalizeEnvEntries(value, field = 'env') {
  if (value === undefined || value === null) {
    return [];
  }
  /** @type {Array<{ name: string, value: string }>} */
  let entries;
  if (Array.isArray(value)) {
    entries = value.map((entry, index) => {
      if (
        entry === null ||
        typeof entry !== 'object' ||
        typeof entry.name !== 'string' ||
        typeof entry.value !== 'string'
      ) {
        throw new InputError(`${field}[${index}] 必须是 {name, value} 环境变量对象`);
      }
      return { name: entry.name, value: entry.value };
    });
  } else if (typeof value === 'object') {
    entries = Object.entries(value).map(([name, envValue]) => ({
      name,
      value: String(envValue),
    }));
  } else {
    throw new InputError(`${field} 必须是对象或 {name, value} 数组`);
  }

  const seen = new Set();
  for (const entry of entries) {
    if (entry.name === '' || entry.name.includes('=') || entry.name.includes('\u0000')) {
      throw new InputError(`${field} 包含非法变量名: ${entry.name}`);
    }
    if (entry.value.includes('\u0000')) {
      throw new InputError(`${field}.${entry.name} 包含 NUL`);
    }
    if (seen.has(entry.name)) {
      throw new InputError(`${field} 包含重复变量: ${entry.name}`);
    }
    seen.add(entry.name);
  }
  return entries;
}

/**
 * Normalize one user-supplied MCP server into the exact ACP v1 shape.
 *
 * ACP/DSH facts this enforces:
 * - stdio entries have no `type` and require an absolute `command`;
 * - HTTP entries use `type: "http"` and an array of `{name, value}` headers;
 * - SSE and ACP transports are not supported by `dsh-acp`.
 *
 * @param {any} raw
 * @param {number} [index]
 * @returns {Record<string, any>}
 */
export function normalizeMcpServer(raw, index = 0) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InputError(`mcpServers[${index}] 必须是对象`);
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    throw new InputError(`mcpServers[${index}] 缺少 name`);
  }
  if (/[\u0000-\u001f\u007f]/.test(raw.name)) {
    throw new InputError(`mcpServers[${index}].name 包含控制字符`);
  }

  const type = typeof raw.type === 'string' ? raw.type.toLowerCase() : undefined;
  if (type === 'sse') {
    throw new InputError(
      `mcpServers[${index}] 使用 SSE；DSH ACP 只支持 Streamable HTTP（type:"http"）。` +
        '请改用网关的 HTTP MCP endpoint（gateway.mcpUrl），或先把 SSE 目标转换为 Streamable HTTP。',
      { code: 'mcp_sse_unsupported' },
    );
  }
  if (type === 'acp') {
    throw new InputError(`mcpServers[${index}] 的 ACP transport 不受 dsh-acp 支持`, {
      code: 'mcp_acp_unsupported',
    });
  }

  if (type === 'http' || (type === undefined && typeof raw.url === 'string')) {
    if (typeof raw.url !== 'string' || raw.url === '') {
      throw new InputError(`mcpServers[${index}] 缺少 url`);
    }
    assertHttpUrl(raw.url, `mcpServers[${index}].url`);
    return {
      name: raw.name,
      type: 'http',
      url: raw.url,
      headers: normalizeHeaderEntries(raw.headers, `mcpServers[${index}].headers`),
    };
  }

  if (type === 'stdio' || type === undefined || typeof raw.command === 'string') {
    if (typeof raw.command !== 'string' || raw.command === '') {
      throw new InputError(`mcpServers[${index}] 缺少 command（stdio）或 url（HTTP）`);
    }
    if (!path.isAbsolute(raw.command)) {
      throw new InputError(`mcpServers[${index}].command 必须是绝对路径`);
    }
    const args = raw.args === undefined ? [] : raw.args;
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new InputError(`mcpServers[${index}].args 必须是字符串数组`);
    }
    return {
      name: raw.name,
      command: raw.command,
      args,
      env: normalizeEnvEntries(raw.env, `mcpServers[${index}].env`),
    };
  }

  throw new InputError(`mcpServers[${index}] 的 transport 不受支持: ${String(raw.type)}`);
}

/**
 * @param {unknown} input
 * @returns {Array<Record<string, any>>}
 */
export function normalizeMcpServers(input) {
  if (input === undefined || input === null) {
    return [];
  }
  if (!Array.isArray(input)) {
    throw new InputError('mcpServers 必须是数组');
  }
  const servers = input.map((server, index) => normalizeMcpServer(server, index));
  const names = new Set();
  for (const server of servers) {
    const key = server.name.trim().toLowerCase();
    if (names.has(key)) {
      throw new InputError(`mcpServers 包含重复 name: ${server.name}`);
    }
    names.add(key);
  }
  return servers;
}

/**
 * Merge an additional MCP server into a list, replacing same-named entries.
 *
 * @param {Array<Record<string, any>>} base
 * @param {Array<Record<string, any>>} extra
 * @param {import('./logger.js').Logger} [logger]
 * @returns {Array<Record<string, any>>}
 */
export function mergeMcpServers(base, extra, logger) {
  const result = [...base];
  for (const server of extra) {
    const key = server.name.trim().toLowerCase();
    const index = result.findIndex((entry) => entry.name.trim().toLowerCase() === key);
    if (index === -1) {
      result.push(server);
    } else {
      logger?.warn(`MCP server 名称冲突，使用网关配置覆盖: ${server.name}`);
      result[index] = server;
    }
  }
  return result;
}

/**
 * Redact credentials and query strings from a URL before exposing it.
 *
 * @param {string} value
 * @returns {string}
 */
function redactUrl(value) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return '(invalid-url)';
  }
}

/**
 * Expose a safe summary of MCP servers (no header/env values or secrets).
 *
 * @param {Array<Record<string, any>>} servers
 */
export function describeMcpServers(servers) {
  if (!Array.isArray(servers)) {
    return [];
  }
  return servers.map((server) => ({
    name: server.name,
    type: server.type ?? 'stdio',
    ...(typeof server.url === 'string' ? { url: redactUrl(server.url) } : {}),
    ...(typeof server.command === 'string' ? { command: server.command } : {}),
    ...(Array.isArray(server.headers)
      ? { headerNames: server.headers.map((entry) => entry.name) }
      : {}),
    ...(Array.isArray(server.env) ? { envNames: server.env.map((entry) => entry.name) } : {}),
  }));
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {(value: string) => string} [transform]
 * @returns {string | undefined}
 */
function optionalString(value, field, transform) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InputError(`${field} 必须是字符串`);
  }
  return transform === undefined ? value : transform(value);
}

/**
 * Normalize gateway MCP configuration, merging instance defaults.
 *
 * @param {Record<string, any>} [input]
 * @param {Record<string, any>} [defaults]
 * @returns {Record<string, any>}
 */
export function normalizeGatewayConfig(input = {}, defaults = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new InputError('gateway 必须是对象');
  }

  const pick = (name, ...aliases) => {
    for (const key of [name, ...aliases]) {
      if (input[key] !== undefined) {
        return input[key];
      }
    }
    for (const key of [name, ...aliases]) {
      if (defaults[key] !== undefined) {
        return defaults[key];
      }
    }
    return undefined;
  };

  const mcpUrl = optionalString(pick('mcpUrl', 'mcpURL', 'url'), 'gateway.mcpUrl', (value) =>
    assertHttpUrl(value, 'gateway.mcpUrl'),
  );
  const gatewayId = optionalString(pick('gatewayId', 'gateway_id'), 'gateway.gatewayId');
  const targetId = optionalString(pick('targetId', 'target_id'), 'gateway.targetId');
  const targetName = optionalString(pick('targetName', 'target_name'), 'gateway.targetName');
  const serverName =
    optionalString(pick('serverName', 'server_name'), 'gateway.serverName') ?? DEFAULT_GATEWAY_NAME;
  if (/[\u0000-\u001f\u007f]/.test(serverName) || serverName.trim() === '') {
    throw new InputError('gateway.serverName 非法');
  }

  const transport = (
    optionalString(pick('transport'), 'gateway.transport') ?? 'auto'
  ).toLowerCase();
  if (!['auto', 'http', 'sse'].includes(transport)) {
    throw new InputError(`不支持的 gateway.transport: ${transport}`);
  }

  const serverTypeRaw = optionalString(
    pick('serverType', 'server_type'),
    'gateway.serverType',
  );
  const serverType = serverTypeRaw?.toLowerCase();
  if (
    serverType !== undefined &&
    !['auto', 'http', 'streamable_http', 'streamable-http', 'sse'].includes(serverType)
  ) {
    throw new InputError(`不支持的 gateway.serverType: ${serverType}`);
  }

  const defaultHeaders = normalizeHeaderEntries(defaults.headers, 'gateway.headers');
  const inputHeaders =
    input.headers === undefined ? [] : normalizeHeaderEntries(input.headers, 'gateway.headers');
  const headers = mergeHeaderEntries(defaultHeaders, inputHeaders);

  const apiKey = optionalString(pick('apiKey', 'api_key'), 'gateway.apiKey')?.trim() || undefined;
  const apiKeyHeader = optionalString(pick('apiKeyHeader', 'api_key_header'), 'gateway.apiKeyHeader');
  if (apiKeyHeader !== undefined && !HEADER_NAME.test(apiKeyHeader)) {
    throw new InputError(`gateway.apiKeyHeader 非法: ${apiKeyHeader}`);
  }
  const apiKeyPrefix = optionalString(pick('apiKeyPrefix', 'api_key_prefix'), 'gateway.apiKeyPrefix');
  const bearerToken =
    optionalString(pick('bearerToken', 'bearer_token'), 'gateway.bearerToken')?.trim() || undefined;
  const accessToken =
    optionalString(
      pick('accessToken', 'access_token', 'workloadAccessToken', 'workload_access_token'),
      'gateway.accessToken',
    )?.trim() || undefined;
  const accessTokenHeader =
    optionalString(
      pick('accessTokenHeader', 'access_token_header'),
      'gateway.accessTokenHeader',
    ) ?? 'X-HW-AgentGateway-Workload-Access-Token';
  if (!HEADER_NAME.test(accessTokenHeader)) {
    throw new InputError(`gateway.accessTokenHeader 非法: ${accessTokenHeader}`);
  }
  const userId = optionalString(pick('userId', 'user_id'), 'gateway.userId');
  const userIdHeader =
    optionalString(pick('userIdHeader', 'user_id_header'), 'gateway.userIdHeader') ??
    'X-HW-AgentGateway-User-Id';
  if (!HEADER_NAME.test(userIdHeader)) {
    throw new InputError(`gateway.userIdHeader 非法: ${userIdHeader}`);
  }

  const rawTtl = pick('cacheTtlMs', 'cache_ttl_ms');
  const cacheTtlMs =
    rawTtl === undefined ? 300_000 : Number(rawTtl);
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) {
    throw new InputError('gateway.cacheTtlMs 必须是非负数');
  }

  const explicitEnabled = pick('enabled');
  const enabled =
    explicitEnabled === undefined
      ? Boolean(mcpUrl !== undefined || gatewayId !== undefined)
      : Boolean(explicitEnabled);
  const rawUseAuthorizerKey = pick('useAuthorizerKey', 'use_authorizer_key');
  const useAuthorizerKey =
    rawUseAuthorizerKey === undefined
      ? true
      : !(
          rawUseAuthorizerKey === false ||
          rawUseAuthorizerKey === 0 ||
          rawUseAuthorizerKey === '0' ||
          rawUseAuthorizerKey === 'false'
        );

  return {
    enabled,
    mcpUrl,
    gatewayId,
    targetId,
    targetName,
    serverName,
    serverType,
    transport,
    headers,
    apiKey,
    apiKeyHeader,
    apiKeyPrefix,
    bearerToken,
    accessToken,
    accessTokenHeader,
    userId,
    userIdHeader,
    useAuthorizerKey,
    cacheTtlMs,
  };
}

/**
 * Some control-plane fields are JSON-encoded strings; parse the common ones.
 *
 * @param {unknown} value
 * @returns {any}
 */
function parseMaybeJson(value) {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * @param {any} object
 * @param {string[]} keys
 * @returns {Record<string, any> | null}
 */
function firstObject(object, keys) {
  if (object === null || typeof object !== 'object' || Array.isArray(object)) {
    return null;
  }
  for (const key of keys) {
    const value = parseMaybeJson(object[key]);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value;
    }
  }
  return null;
}

/**
 * @param {any} object
 * @param {string[]} keys
 * @returns {string | null}
 */
function firstString(object, keys) {
  if (object === null || typeof object !== 'object' || Array.isArray(object)) {
    return null;
  }
  for (const key of keys) {
    const value = object[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return null;
}

/**
 * Extract the MCP endpoint facts from a control-plane target payload.
 *
 * The control-plane shape is not fully documented and differs between a list
 * summary and a target detail: details usually carry `target_configuration`,
 * while list rows may only carry `target_id`/`name`/status. The resolver
 * therefore fetches details after selecting a row, and this extractor accepts
 * snake_case/camelCase, JSON-encoded sub-objects and the common endpoint
 * aliases.
 *
 * @param {any} target
 * @returns {{ endpoint: string | null, serverType: string | null, headers: unknown, name: string | null, configuration: Record<string, any> | null }}
 */
export function extractGatewayTarget(target) {
  const parsed = parseMaybeJson(target);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdapterError('AgentArts 网关 target 返回为空或不是对象', {
      code: 'gateway_target_invalid',
      statusCode: 502,
    });
  }
  const configuration = firstObject(parsed, [
    'target_configuration',
    'targetConfiguration',
    'configuration',
    'config',
  ]);
  const mcpServer =
    firstObject(configuration, [
      'mcp_server',
      'mcpServer',
      'mcp_server_configuration',
      'mcpServerConfiguration',
      'mcp_server_config',
      'mcpServerConfig',
      'mcp',
      'server',
      'server_configuration',
      'serverConfiguration',
    ]) ??
    firstObject(parsed, [
      'mcp_server',
      'mcpServer',
      'mcp_server_configuration',
      'mcpServerConfiguration',
      'mcp_server_config',
      'mcpServerConfig',
      'mcp',
      'server',
      'server_configuration',
      'serverConfiguration',
    ]);

  const endpoint =
    firstString(mcpServer, [
      'endpoint',
      'url',
      'server_url',
      'serverUrl',
      'address',
      'uri',
      'base_url',
      'baseUrl',
    ]) ??
    endpointFromNested(mcpServer) ??
    endpointFromNested(configuration) ??
    endpointFromNested(parsed) ??
    firstString(configuration, ['endpoint', 'url']) ??
    firstString(parsed, ['endpoint', 'url']);

  const serverType =
    firstString(mcpServer, ['server_type', 'serverType', 'transport', 'type']) ??
    firstString(configuration, ['server_type', 'serverType']) ??
    firstString(parsed, ['server_type', 'serverType']);

  const headers =
    (mcpServer !== null && (mcpServer.headers ?? mcpServer.header)) ??
    (configuration !== null && (configuration.headers ?? configuration.header)) ??
    parsed.headers ??
    parsed.header;

  return {
    endpoint,
    serverType,
    headers,
    name: typeof parsed.name === 'string' ? parsed.name : null,
    configuration,
  };
}

/**
 * @param {any} value
 * @param {string} prefix
 * @param {number} depth
 * @param {string[]} output
 * @returns {string[]}
 */
function collectKeyPaths(value, prefix = '', depth = 0, output = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || depth > 4) {
    return output;
  }
  for (const [key, child] of Object.entries(value)) {
    if (output.length >= 80) {
      return output;
    }
    if (key === 'headers' || key === 'header' || key === 'env') {
      output.push(`${prefix}${key}[]`);
      continue;
    }
    const path = `${prefix}${key}`;
    output.push(path);
    if (child !== null && typeof child === 'object') {
      if (Array.isArray(child)) {
        if (child[0] !== null && typeof child[0] === 'object') {
          collectKeyPaths(child[0], `${path}[].`, depth + 1, output);
        }
      } else {
        collectKeyPaths(child, `${path}.`, depth + 1, output);
      }
    }
  }
  return output;
}

/**
 * A redacted structural summary for diagnostics: keys only, never values.
 *
 * @param {any} target
 * @returns {Record<string, any>}
 */
export function describeTargetShape(target) {
  const parsed = parseMaybeJson(target);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { type: typeof parsed };
  }
  const configuration = firstObject(parsed, [
    'target_configuration',
    'targetConfiguration',
    'configuration',
    'config',
  ]);
  const mcpServer =
    firstObject(configuration, [
      'mcp_server',
      'mcpServer',
      'mcp_server_configuration',
      'mcpServerConfiguration',
      'mcp_server_config',
      'mcpServerConfig',
      'mcp',
      'server',
      'server_configuration',
      'serverConfiguration',
    ]) ??
    firstObject(parsed, [
      'mcp_server',
      'mcpServer',
      'mcp_server_configuration',
      'mcpServerConfiguration',
      'mcp_server_config',
      'mcpServerConfig',
      'mcp',
      'server',
      'server_configuration',
      'serverConfiguration',
    ]);
  return {
    keys: Object.keys(parsed),
    configurationKeys: configuration === null ? [] : Object.keys(configuration),
    mcpServerKeys: mcpServer === null ? [] : Object.keys(mcpServer),
    targetType: typeof parsed.target_type === 'string' ? parsed.target_type : null,
    status: typeof parsed.status === 'string' ? parsed.status : null,
    paths: collectKeyPaths(parsed),
  };
}

/**
 * Find an endpoint in common nested objects, including endpoint objects such
 * as `{ url, headers }`.
 *
 * @param {Record<string, any> | null} object
 * @returns {string | null}
 */
function endpointFromNested(object) {
  if (object === null || typeof object !== 'object') {
    return null;
  }
  const keys = [
    'connection',
    'transport',
    'http',
    'configuration',
    'config',
    'server',
    'server_configuration',
    'serverConfiguration',
    'mcp',
    'endpoint',
    'url',
  ];
  for (const key of keys) {
    const value = parseMaybeJson(object[key]);
    if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) {
      return value;
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const direct = firstString(value, ['url', 'endpoint', 'uri', 'address']);
      if (direct !== null && /^https?:\/\//i.test(direct.trim())) {
        return direct;
      }
      for (const nestedKey of ['connection', 'transport', 'http', 'configuration', 'config']) {
        const nested = firstObject(value, [nestedKey]);
        const found = nested === null ? null : firstString(nested, ['url', 'endpoint', 'uri', 'address']);
        if (found !== null && /^https?:\/\//i.test(found.trim())) {
          return found;
        }
      }
    }
  }
  return null;
}

/**
 * Unwrap the common `{ target: ... }` detail envelope.
 *
 * @param {any} data
 * @returns {any}
 */
function unwrapTarget(data) {
  const parsed = parseMaybeJson(data);
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of ['target', 'detail', 'target_detail', 'targetDetail']) {
      if (parsed[key] !== null && typeof parsed[key] === 'object') {
        return parsed[key];
      }
    }
    if (Array.isArray(parsed.targets) && parsed.targets.length === 1) {
      return parsed.targets[0];
    }
  }
  return parsed;
}

/**
 * @param {any} target
 * @returns {string | null}
 */
function targetIdOf(target) {
  if (target === null || typeof target !== 'object') {
    return null;
  }
  for (const key of ['target_id', 'targetId', 'id']) {
    if (typeof target[key] === 'string' && target[key] !== '') {
      return target[key];
    }
  }
  return null;
}

/**
 * @param {string} value
 * @param {string} field
 * @returns {string}
 */
function assertHttpUrl(value, field) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new InputError(`${field} 必须是绝对 HTTP(S) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InputError(`${field} 必须是绝对 HTTP(S) URL`);
  }
  return value;
}

/**
 * Choose the ACP transport for the gateway endpoint.
 *
 * @param {'auto' | 'http' | 'sse'} transport
 * @param {string | null} serverType
 * @param {string} endpoint
 * @returns {boolean}
 */
function shouldUseSseBridge(transport, serverType, endpoint) {
  if (transport === 'sse') {
    return true;
  }
  if (transport === 'http') {
    return false;
  }
  if (typeof serverType === 'string' && serverType.toLowerCase().includes('sse')) {
    return true;
  }
  try {
    const pathname = new URL(endpoint).pathname.replace(/\/+$/, '');
    return /\/sse$/i.test(pathname);
  } catch {
    return false;
  }
}

/**
 * @param {any} info
 * @returns {string | null}
 */
function gatewayAuthType(info) {
  if (info === null || typeof info !== 'object') {
    return null;
  }
  const value = info.authorizer_type ?? info.authorizerType;
  return typeof value === 'string' ? value.toLowerCase() : null;
}

/**
 * @param {any} info
 * @returns {string | null}
 */
function gatewayAuthHeaderName(info) {
  if (info === null || typeof info !== 'object') {
    return null;
  }
  const configuration =
    info.authorizer_configuration ?? info.authorizerConfiguration ?? {};
  /** @type {any[]} */
  const candidates = [];
  if (configuration !== null && typeof configuration === 'object') {
    for (const key of [
      'header_name',
      'headerName',
      'api_key_header',
      'apiKeyHeader',
      'token_header',
      'tokenHeader',
    ]) {
      candidates.push(configuration[key]);
    }
    for (const nestedKey of [
      'api_key_configuration',
      'apiKeyConfiguration',
      'custom_jwt_configuration',
      'customJwtConfiguration',
    ]) {
      const nested = configuration[nestedKey];
      if (nested !== null && typeof nested === 'object') {
        for (const key of ['header_name', 'headerName', 'token_header', 'tokenHeader']) {
          candidates.push(nested[key]);
        }
      }
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && HEADER_NAME.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Some control-plane responses expose the configured API key value in the
 * authorizer configuration. Use it only when the caller did not set one.
 *
 * @param {any} info
 * @returns {string | null}
 */
function gatewayAuthorizerKey(info) {
  if (info === null || typeof info !== 'object') {
    return null;
  }
  const configuration =
    info.authorizer_configuration ?? info.authorizerConfiguration;
  if (configuration === null || typeof configuration !== 'object' || Array.isArray(configuration)) {
    return null;
  }
  /** @type {any[]} */
  const holders = [configuration];
  for (const key of [
    'api_key_configuration',
    'apiKeyConfiguration',
    'api_key',
    'apiKey',
  ]) {
    const value = configuration[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      holders.push(value);
    }
  }
  const candidates = [];
  for (const holder of holders) {
    for (const key of ['api_key', 'apiKey', 'key', 'value', 'secret']) {
      candidates.push(holder[key]);
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length >= 8) {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * @param {any} info
 * @returns {string[]}
 */
function gatewayAuthConfigKeys(info) {
  if (info === null || typeof info !== 'object') {
    return [];
  }
  const configuration =
    info.authorizer_configuration ?? info.authorizerConfiguration;
  if (configuration === null || typeof configuration !== 'object' || Array.isArray(configuration)) {
    return [];
  }
  const keys = [];
  for (const [key, value] of Object.entries(configuration)) {
    keys.push(key);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const nested of Object.keys(value)) {
        keys.push(`${key}.${nested}`);
      }
    }
  }
  return keys;
}

/**
 * @param {string | null} authType
 * @returns {string | null}
 */
function gatewayAuthHint(authType) {
  switch (authType) {
    case 'api_key':
      return '网关使用 API Key 授权：设置 gateway.apiKey 或 DSH_AGENTARTS_GATEWAY_API_KEY。AgentArts 网关要求 Authorization: Bearer <API Key>。';
    case 'custom_jwt':
      return '网关使用 JWT 授权：设置 gateway.bearerToken 或 DSH_AGENTARTS_GATEWAY_BEARER_TOKEN。';
    case 'iam':
      return '网关使用 IAM 授权：设置 gateway.accessToken（默认头 X-HW-AgentGateway-Workload-Access-Token）或改用 X-Auth-Token。';
    default:
      return null;
  }
}

/**
 * Resolve gateway MCP entries with a small TTL cache.
 */
export class GatewayMcpResolver {
  /**
   * @param {Record<string, any>} [config]
   * @param {object} [options]
   * @param {() => any} [options.clientFactory]
   * @param {import('./logger.js').Logger} [options.logger]
   * @param {() => number} [options.now]
   */
  constructor(config = {}, options = {}) {
    this.defaults = normalizeGatewayConfig(config);
    this.clientFactory = options.clientFactory ?? (() => new GatewayClient());
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    /** @type {Map<string, { value: any, expiresAt: number }>} */
    this.cache = new Map();
    /** @type {Map<string, { value: any, expiresAt: number }>} */
    this.gatewayInfoCache = new Map();
  }

  /**
   * @param {Record<string, any>} [override] per-request gateway config
   * @returns {Promise<{ server: Record<string, any>, meta: Record<string, any> } | null>}
   */
  async resolve(override = {}) {
    const config = normalizeGatewayConfig(override, this.defaults);
    if (!config.enabled) {
      return null;
    }
    const key = JSON.stringify({
      mcpUrl: config.mcpUrl,
      gatewayId: config.gatewayId,
      targetId: config.targetId,
      targetName: config.targetName,
      serverName: config.serverName,
      serverType: config.serverType,
      transport: config.transport,
      headers: config.headers,
      apiKey: config.apiKey,
      apiKeyHeader: config.apiKeyHeader,
      apiKeyPrefix: config.apiKeyPrefix,
      bearerToken: config.bearerToken,
      accessToken: config.accessToken,
      accessTokenHeader: config.accessTokenHeader,
      userId: config.userId,
      userIdHeader: config.userIdHeader,
    });
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAt > this.now()) {
      return cached.value;
    }

    const value = await this.#resolveUncached(config);
    if (config.cacheTtlMs > 0) {
      this.cache.set(key, { value, expiresAt: this.now() + config.cacheTtlMs });
    }
    return value;
  }

  /** Drop cached resolutions (e.g. after a target update). */
  clearCache() {
    this.cache.clear();
    this.gatewayInfoCache.clear();
  }

  /**
   * @param {Record<string, any>} config
   */
  async #resolveUncached(config) {
    /** @type {any} */
    let target = null;
    /** @type {{ endpoint: string | null, serverType: string | null, headers: unknown, name: string | null } | null} */
    let extracted = null;
    let source = 'direct';
    let endpoint = config.mcpUrl ?? null;

    if (endpoint === null) {
      target = await this.#getTarget(config);
      extracted = extractGatewayTarget(target);
      endpoint = extracted.endpoint;
      source = 'control-plane';
      if (endpoint === null) {
        const shape = describeTargetShape(target);
        this.logger?.warn(
          `网关 target ${config.targetId ?? config.targetName ?? ''} 缺少 MCP endpoint；` +
            `target 结构: ${JSON.stringify(shape)}`,
        );
        throw new AdapterError(
          `网关 target ${config.targetId ?? config.targetName ?? ''} 没有可用的 MCP endpoint（mcp_server.endpoint/url），` +
            '请检查 target 类型与配置，或直接配置 gateway.mcpUrl。',
          {
            code: 'gateway_target_endpoint_missing',
            statusCode: 502,
            data: {
              targetId: targetIdOf(target) ?? config.targetId ?? null,
              targetName: config.targetName ?? target?.name ?? null,
              shape,
            },
          },
        );
      }
      if (extracted.headers !== undefined) {
        config = {
          ...config,
          headers: mergeHeaderEntries(
            normalizeHeaderEntries(extracted.headers, 'target.headers'),
            config.headers,
          ),
        };
      }
    }

    assertHttpUrl(endpoint, 'gateway MCP endpoint');

    const gatewayInfo =
      config.gatewayId === undefined ? null : await this.#getGatewayInfo(config);
    const authType = gatewayAuthType(gatewayInfo);
    const authHeaderName = gatewayAuthHeaderName(gatewayInfo);
    const authHint = gatewayAuthHint(authType);
    const authorizerKey = gatewayAuthorizerKey(gatewayInfo);
    const authorizerKeyAvailable = authorizerKey !== null;
    let authKeyFromGateway = false;
    if (
      config.apiKey === undefined &&
      authType === 'api_key' &&
      config.useAuthorizerKey === true &&
      authorizerKey !== null
    ) {
      config = { ...config, apiKey: authorizerKey };
      authKeyFromGateway = true;
    }
    const hasAuthMaterial =
      config.apiKey !== undefined ||
      config.bearerToken !== undefined ||
      config.accessToken !== undefined;
    const missingForAuthorizer =
      (authType === 'api_key' && config.apiKey === undefined) ||
      (authType === 'custom_jwt' &&
        config.bearerToken === undefined &&
        config.accessToken === undefined);
    if (missingForAuthorizer) {
      throw new AdapterError(
        `AgentArts 网关需要认证（authorizer_type=${authType}）。${authHint ?? ''}`,
        {
          code: 'gateway_auth_required',
          statusCode: 401,
          data: { authType, authHeaderName, hint: authHint },
        },
      );
    }
    if (authType === 'iam' && !hasAuthMaterial) {
      this.logger?.warn(
        `网关 authorizer_type=iam 且没有显式 token；将只依赖运行时透传的 workload token。${authHint ?? ''}`,
      );
    }
    const apiKeyHeader =
      authHeaderName ??
      config.apiKeyHeader ??
      (authType === 'api_key' ? 'Authorization' : 'x-api-key');
    const apiKeyPrefix =
      config.apiKeyPrefix ??
      (apiKeyHeader.toLowerCase() === 'authorization' ? 'Bearer ' : '');

    const headers = mergeHeaderEntries(
      config.headers,
      normalizeHeaderEntries(
        {
          ...(config.accessToken === undefined
            ? {}
            : { [config.accessTokenHeader]: config.accessToken }),
          ...(config.userId === undefined ? {} : { [config.userIdHeader]: config.userId }),
          ...(config.apiKey === undefined
            ? {}
            : { [apiKeyHeader]: `${apiKeyPrefix}${config.apiKey}` }),
          ...(config.bearerToken === undefined
            ? {}
            : { authorization: `Bearer ${config.bearerToken}` }),
        },
        'gateway.authHeaders',
      ),
    );

    const serverType = extracted?.serverType ?? config.serverType ?? null;
    const useSseBridge = shouldUseSseBridge(config.transport, serverType, endpoint);
    if (serverType !== null && serverType.toLowerCase().includes('sse') && !useSseBridge) {
      this.logger?.warn(
        `网关 target ${extracted?.name ?? ''} 的上游声明为 SSE，但 transport=${config.transport}；` +
          '如果连接失败，请设置 gateway.transport="sse" 或使用网关的 Streamable HTTP endpoint。',
      );
    }

    const server = useSseBridge
      ? {
          name: config.serverName,
          command: process.execPath,
          args: [SSE_BRIDGE_PATH, endpoint],
          env: [
            {
              name: 'MCP_BRIDGE_HEADERS',
              value: JSON.stringify(Object.fromEntries(headers.map((entry) => [entry.name, entry.value]))),
            },
          ],
        }
      : {
          name: config.serverName,
          type: 'http',
          url: endpoint,
          headers,
        };

    const meta = {
      source,
      transport: useSseBridge ? 'sse-bridge' : 'http',
      gatewayId: config.gatewayId ?? null,
      targetId: targetIdOf(target) ?? config.targetId ?? null,
      targetName: config.targetName ?? target?.name ?? null,
      serverType,
      authType,
      authHeaderName,
      authHint,
      authConfigKeys: gatewayAuthConfigKeys(gatewayInfo),
      authKeyFromGateway,
      authorizerKeyAvailable,
      endpoint: redactUrl(endpoint),
      headerNames: headers.map((entry) => entry.name),
    };
    this.logger?.info(
      `AgentArts 网关 MCP 已接入: name=${server.name} source=${source} transport=${meta.transport} endpoint=${meta.endpoint}` +
        (meta.targetName === null ? '' : ` target=${meta.targetName}`),
    );
    return { server, meta };
  }

  /**
   * Fetch (and cache) the gateway resource to learn its authorizer type.
   * Failures are non-fatal: the request may still succeed with explicit headers.
   *
   * @param {Record<string, any>} config
   * @returns {Promise<any | null>}
   */
  async #getGatewayInfo(config) {
    if (config.gatewayId === undefined) {
      return null;
    }
    const cached = this.gatewayInfoCache.get(config.gatewayId);
    if (cached !== undefined && cached.expiresAt > this.now()) {
      return cached.value;
    }
    let client;
    try {
      client = this.clientFactory();
    } catch {
      return null;
    }
    try {
      const result = await client.getGateway(config.gatewayId);
      if (result?.success === true) {
        const info = result.data?.gateway ?? result.data;
        this.gatewayInfoCache.set(config.gatewayId, {
          value: info,
          expiresAt: this.now() + (config.cacheTtlMs > 0 ? config.cacheTtlMs : 300_000),
        });
        return info;
      }
      this.logger?.debug(
        `读取网关 ${config.gatewayId} 失败: ${result?.error ?? 'unknown error'}`,
      );
    } catch (error) {
      this.logger?.debug(
        `读取网关 ${config.gatewayId} 失败: ${error?.message ?? error}`,
      );
    }
    return null;
  }

  /**
   * @param {Record<string, any>} config
   * @returns {Promise<any>}
   */
  async #getTarget(config) {
    if (config.gatewayId === undefined) {
      throw new InputError('配置 gateway.mcpUrl，或提供 gatewayId + targetId/targetName', {
        code: 'gateway_target_not_configured',
      });
    }
    let client;
    try {
      client = this.clientFactory();
    } catch (error) {
      throw new AdapterError(`无法创建 AgentArts GatewayClient: ${error?.message ?? error}`, {
        code: 'gateway_client_unavailable',
        statusCode: 502,
        cause: error,
      });
    }

    let result;
    try {
      if (config.targetId !== undefined) {
        result = await client.getGatewayTarget(config.gatewayId, config.targetId);
      } else {
        result = await client.listGatewayTargets(config.gatewayId, { limit: 100, offset: 0 });
      }
    } catch (error) {
      throw new AdapterError(`查询 AgentArts 网关 target 失败: ${error?.message ?? error}`, {
        code: 'gateway_target_unavailable',
        statusCode: 502,
        cause: error,
      });
    }

    if (result === null || result === undefined || result.success !== true) {
      throw new AdapterError(
        `查询 AgentArts 网关 target 失败: ${result?.error ?? 'unknown error'}`,
        {
          code: 'gateway_target_unavailable',
          statusCode: 502,
          data: { statusCode: result?.statusCode ?? null, error: result?.error ?? null },
        },
      );
    }

    const data = parseMaybeJson(result.data);
    if (config.targetId !== undefined) {
      return unwrapTarget(data);
    }

    const rawTargets = Array.isArray(data?.targets)
      ? data.targets
      : Array.isArray(data?.items)
        ? data.items
        : Array.isArray(data)
          ? data
          : [];
    const targets = rawTargets.map(unwrapTarget);
    /** @type {any} */
    let selected;
    if (config.targetName !== undefined) {
      selected = targets.find((entry) => entry?.name === config.targetName);
      if (selected === undefined) {
        throw new AdapterError(`网关 ${config.gatewayId} 下没有名为 ${config.targetName} 的 target`, {
          code: 'gateway_target_not_found',
          statusCode: 404,
        });
      }
    } else if (targets.length === 1) {
      selected = targets[0];
    } else {
      throw new AdapterError(
        `网关 ${config.gatewayId} 下有 ${targets.length} 个 target，请指定 gateway.targetId 或 gateway.targetName`,
        { code: 'gateway_target_ambiguous', statusCode: 409 },
      );
    }

    // List rows are summaries in some control-plane versions; fetch details to
    // get target_configuration.mcp_server.endpoint. Some deployments return no
    // target_id in the summary, so fall back to a target-* name as the id.
    const selectedId =
      targetIdOf(selected) ??
      (typeof selected?.name === 'string' && /^target-[A-Za-z0-9_-]+$/.test(selected.name)
        ? selected.name
        : null);
    if (typeof selectedId === 'string' && selectedId !== '') {
      try {
        const detail = await client.getGatewayTarget(config.gatewayId, selectedId);
        if (detail?.success === true) {
          return unwrapTarget(detail.data);
        }
        this.logger?.warn(
          `读取 target ${selectedId} 详情失败（将使用列表摘要）: ${detail?.error ?? 'unknown error'}`,
        );
      } catch (error) {
        this.logger?.warn(
          `读取 target ${selectedId} 详情失败（将使用列表摘要）: ${error?.message ?? error}`,
        );
      }
    }
    return selected;
  }
}
