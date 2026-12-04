/**
 * Configuration resolution.
 *
 * Every knob can be set explicitly (tests, embedding) or through environment
 * variables (container deployment). Explicit options always win.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { splitArgs } from './acp-client.js';
import { createLogger } from './logger.js';
import { SYSTEM_PROMPT_PATCH } from './system-prompt.js';

/** Patch that mounts the token-forwarding plugin into the ACP profile. */
export const TOKEN_STREAM_PATCH = fileURLToPath(
  new URL('../dsh-plugin/assistant-token-stream.patch.yml', import.meta.url),
);

/** Patch that mounts the AgentArts browser tools into the ACP profile. */
export const BROWSER_PATCH = fileURLToPath(
  new URL('../dsh-plugin/agentarts-browser.patch.yml', import.meta.url),
);

/**
 * @param {unknown} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
export function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'y'].includes(text)) {
    return true;
  }
  if (['0', 'false', 'no', 'off', 'n'].includes(text)) {
    return false;
  }
  return fallback;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * @param {unknown} value
 * @param {Record<string, any>} fallback
 * @returns {Record<string, any>}
 */
function parseJsonObject(value, fallback = {}) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'object') {
    return /** @type {Record<string, any>} */ (value);
  }
  try {
    const parsed = JSON.parse(String(value));
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Read adapter configuration from environment variables.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadConfigFromEnv(env = process.env) {
  const acpCwd = env.DSH_ACP_CWD ? path.resolve(env.DSH_ACP_CWD) : null;
  return {
    acp: {
      command: env.DSH_ACP_COMMAND || undefined,
      args: env.DSH_ACP_ARGS ? splitArgs(env.DSH_ACP_ARGS) : undefined,
      cwd: acpCwd ?? undefined,
      env: env.DSH_ACP_CHILD_ENV ? parseJsonObject(env.DSH_ACP_CHILD_ENV, {}) : undefined,
      requestTimeoutMs: parseInteger(env.DSH_ACP_REQUEST_TIMEOUT_MS, 60_000),
      verbose: parseBoolean(env.DSH_ACP_VERBOSE, false),
    },
    defaultCwd: env.DSH_AGENT_CWD ? path.resolve(env.DSH_AGENT_CWD) : (acpCwd ?? process.cwd()),
    model: env.DSH_ACP_MODEL || undefined,
    reasoningEffort: env.DSH_ACP_REASONING_EFFORT || undefined,
    systemPrompt: env.DSH_SYSTEM_PROMPT || env.DSH_ACP_SYSTEM_PROMPT || undefined,
    systemPromptMode: env.DSH_SYSTEM_PROMPT_MODE || undefined,
    permission: {
      mode: env.DSH_ACP_PERMISSION_MODE || 'callback',
      callbackUrl: env.DSH_ACP_APPROVAL_CALLBACK_URL || null,
      headers: parseJsonObject(env.DSH_ACP_APPROVAL_HEADERS, {}),
      timeoutMs: parseInteger(env.DSH_ACP_APPROVAL_TIMEOUT_MS, 300_000),
      fallback: env.DSH_ACP_PERMISSION_FALLBACK || 'cancel',
    },
    gateway: {
      enabled:
        env.DSH_AGENTARTS_GATEWAY_ENABLED === undefined
          ? undefined
          : parseBoolean(env.DSH_AGENTARTS_GATEWAY_ENABLED, false),
      mcpUrl: env.DSH_AGENTARTS_GATEWAY_MCP_URL || undefined,
      gatewayId: env.DSH_AGENTARTS_GATEWAY_ID || undefined,
      targetId: env.DSH_AGENTARTS_GATEWAY_TARGET_ID || undefined,
      targetName: env.DSH_AGENTARTS_GATEWAY_TARGET_NAME || undefined,
      serverName: env.DSH_AGENTARTS_GATEWAY_SERVER_NAME || undefined,
      serverType: env.DSH_AGENTARTS_GATEWAY_SERVER_TYPE || undefined,
      transport: env.DSH_AGENTARTS_GATEWAY_TRANSPORT || undefined,
      headers: parseJsonObject(env.DSH_AGENTARTS_GATEWAY_HEADERS, {}),
      apiKey: env.DSH_AGENTARTS_GATEWAY_API_KEY || undefined,
      apiKeyHeader: env.DSH_AGENTARTS_GATEWAY_API_KEY_HEADER || undefined,
      apiKeyPrefix: env.DSH_AGENTARTS_GATEWAY_API_KEY_PREFIX || undefined,
      bearerToken: env.DSH_AGENTARTS_GATEWAY_BEARER_TOKEN || undefined,
      accessToken: env.DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN || undefined,
      accessTokenHeader: env.DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN_HEADER || undefined,
      userId: env.DSH_AGENTARTS_GATEWAY_USER_ID || undefined,
      userIdHeader: env.DSH_AGENTARTS_GATEWAY_USER_ID_HEADER || undefined,
      useAuthorizerKey:
        env.DSH_AGENTARTS_GATEWAY_USE_AUTHORIZER_KEY === undefined
          ? undefined
          : parseBoolean(env.DSH_AGENTARTS_GATEWAY_USE_AUTHORIZER_KEY, true),
      cacheTtlMs: parseInteger(env.DSH_AGENTARTS_GATEWAY_CACHE_TTL_MS, 300_000),
    },
    browser: {
      // `undefined` means "decide from browserName": a configured resource
      // implies the feature is wanted.
      enabled:
        env.DSH_AGENTARTS_BROWSER_ENABLED === undefined
          ? undefined
          : parseBoolean(env.DSH_AGENTARTS_BROWSER_ENABLED, false),
      browserName: env.DSH_AGENTARTS_BROWSER_NAME || undefined,
      sessionName: env.DSH_AGENTARTS_BROWSER_SESSION_NAME || undefined,
      region: env.DSH_AGENTARTS_BROWSER_REGION || undefined,
      dataEndpoint: env.DSH_AGENTARTS_BROWSER_DATA_ENDPOINT || undefined,
      authType: env.DSH_AGENTARTS_BROWSER_AUTH_TYPE || undefined,
      apiKey: env.DSH_AGENTARTS_BROWSER_API_KEY || undefined,
      sessionTimeout:
        env.DSH_AGENTARTS_BROWSER_SESSION_TIMEOUT === undefined
          ? undefined
          : parseInteger(env.DSH_AGENTARTS_BROWSER_SESSION_TIMEOUT, 900),
      idleTtlMs:
        env.DSH_AGENTARTS_BROWSER_IDLE_TTL_MS === undefined
          ? undefined
          : parseInteger(env.DSH_AGENTARTS_BROWSER_IDLE_TTL_MS, 900_000),
      sdkPath: env.AGENTARTS_SDK_PATH || undefined,
    },
    sessionTtlMs: parseInteger(env.DSH_ACP_SESSION_TTL_MS, 30 * 60 * 1000),
    maxSessions: parseInteger(env.DSH_ACP_MAX_SESSIONS, 50),
    queueTimeoutMs: parseInteger(env.DSH_ACP_QUEUE_TIMEOUT_MS, 60_000),
    promptTimeoutMs: parseInteger(env.DSH_ACP_PROMPT_TIMEOUT_MS, 600_000),
    defaultStream: parseBoolean(env.DSH_ACP_DEFAULT_STREAM, true),
    tokenStream: parseBoolean(env.DSH_ACP_TOKEN_STREAM, true),
    maxRuns: parseInteger(env.DSH_ACP_MAX_RUNS, 32),
    includeRaw: parseBoolean(env.DSH_ACP_INCLUDE_RAW, false),
    allowCwdOverride: parseBoolean(env.DSH_ACP_ALLOW_CWD_OVERRIDE, true),
    eager: parseBoolean(env.DSH_ACP_EAGER, false),
    logLevel: env.DSH_ACP_LOG_LEVEL || 'info',
    runtime: {
      debug: parseBoolean(env.DSH_ACP_DEBUG, false),
      maxConcurrency: parseInteger(env.DSH_ACP_MAX_CONCURRENCY, 15),
      host: env.AGENTARTS_BIND_IP || env.HOST || null,
      port: parseInteger(env.PORT, 8080),
    },
  };
}

/**
 * Resolve final adapter configuration from explicit options + environment.
 *
 * Both nested (`acp`, `permission`, `runtime`) and flat (`acpCommand`,
 * `permissionMode`, ...) option names are accepted.
 *
 * @param {Record<string, any>} [options]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveConfig(options = {}, env = process.env) {
  const envConfig = loadConfigFromEnv(env);
  const acp = {
    ...envConfig.acp,
    ...(options.acp ?? {}),
  };
  if (options.acpCommand !== undefined) {
    acp.command = options.acpCommand;
  }
  if (options.acpArgs !== undefined) {
    acp.args = options.acpArgs;
  }
  if (options.acpCwd !== undefined) {
    acp.cwd = options.acpCwd;
  }
  if (options.acpEnv !== undefined) {
    acp.env = options.acpEnv;
  }
  if (options.verboseProtocol !== undefined) {
    acp.verbose = options.verboseProtocol;
  }

  // Token streaming, per-session system prompts and the AgentArts browser tools
  // are delivered by DSH plugins mounted through per-launch patch overlays. They
  // are only possible while we control the launch arguments and the stock `dsh`
  // command is used.
  const requestedTokenStream = options.tokenStream ?? envConfig.tokenStream;
  const browserOptions = { ...envConfig.browser, ...(options.browser ?? {}) };
  const requestedBrowser =
    options.browserEnabled ??
    browserOptions.enabled ??
    (typeof browserOptions.browserName === 'string' && browserOptions.browserName !== '');
  const argsProvided = acp.args !== undefined;
  const canInjectPatches = !argsProvided && acp.command === undefined;
  const tokenPatchInjected = canInjectPatches && requestedTokenStream;
  const browserPatchInjected = canInjectPatches && requestedBrowser;
  if (!argsProvided) {
    acp.args = canInjectPatches
      ? [
          '--profile',
          'acp',
          ...(requestedTokenStream ? ['--patch', TOKEN_STREAM_PATCH] : []),
          ...(requestedBrowser ? ['--patch', BROWSER_PATCH] : []),
          '--patch',
          SYSTEM_PROMPT_PATCH,
        ]
      : ['acp'];
  }
  const tokenPatchMounted = !argsProvided
    ? tokenPatchInjected
    : acp.args.some((arg) => String(arg) === TOKEN_STREAM_PATCH) ||
      acp.args.some((arg) => String(arg).endsWith('assistant-token-stream.patch.yml'));
  const tokenStream = requestedTokenStream && (tokenPatchInjected || tokenPatchMounted);
  const browserPatchMounted = !argsProvided
    ? browserPatchInjected
    : acp.args.some((arg) => String(arg) === BROWSER_PATCH) ||
      acp.args.some((arg) => String(arg).endsWith('agentarts-browser.patch.yml'));
  const browserEnabled = requestedBrowser && (browserPatchInjected || browserPatchMounted);
  acp.env = {
    ...(acp.env ?? {}),
    DSH_ACP_TOKEN_STREAM: tokenStream ? '1' : '0',
    // Only assert the flag when the browser is on: a profile-installed bundle is
    // inert only if the deployment explicitly disabled it.
    ...(browserEnabled ? { DSH_AGENTARTS_BROWSER_ENABLED: '1' } : {}),
  };

  const permission = {
    ...envConfig.permission,
    ...(options.permission ?? {}),
  };
  if (options.permissionMode !== undefined) {
    permission.mode = options.permissionMode;
  }
  if (options.approvalCallbackUrl !== undefined) {
    permission.callbackUrl = options.approvalCallbackUrl;
  }
  if (options.approvalHeaders !== undefined) {
    permission.headers = options.approvalHeaders;
  }
  if (options.approvalTimeoutMs !== undefined) {
    permission.timeoutMs = options.approvalTimeoutMs;
  }
  if (options.permissionFallback !== undefined) {
    permission.fallback = options.permissionFallback;
  }
  if (options.onPermissionRequest !== undefined) {
    permission.onRequest = options.onPermissionRequest;
  }

  const defaultCwd = path.resolve(options.defaultCwd ?? options.agentCwd ?? envConfig.defaultCwd);
  const logLevel = options.logLevel ?? envConfig.logLevel;

  return {
    acp,
    defaultCwd,
    model: options.model ?? envConfig.model,
    reasoningEffort: options.reasoningEffort ?? envConfig.reasoningEffort,
    systemPrompt: options.systemPrompt ?? envConfig.systemPrompt,
    systemPromptMode: options.systemPromptMode ?? envConfig.systemPromptMode,
    permission,
    gateway: { ...envConfig.gateway, ...(options.gateway ?? {}) },
    sessionTtlMs: options.sessionTtlMs ?? envConfig.sessionTtlMs,
    maxSessions: options.maxSessions ?? envConfig.maxSessions,
    queueTimeoutMs: options.queueTimeoutMs ?? envConfig.queueTimeoutMs,
    promptTimeoutMs: options.promptTimeoutMs ?? envConfig.promptTimeoutMs,
    defaultStream: options.defaultStream ?? envConfig.defaultStream,
    tokenStream,
    browser: {
      ...browserOptions,
      enabled: browserEnabled,
      patch: BROWSER_PATCH,
    },
    maxRuns: options.maxRuns ?? envConfig.maxRuns,
    includeRaw: options.includeRaw ?? envConfig.includeRaw,
    allowCwdOverride: options.allowCwdOverride ?? envConfig.allowCwdOverride,
    eager: options.eager ?? envConfig.eager,
    logLevel,
    runtime: {
      ...envConfig.runtime,
      ...(options.runtime ?? {}),
    },
    logger: options.logger ?? createLogger({ level: logLevel }),
  };
}
