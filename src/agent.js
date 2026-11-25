/**
 * DSH-ACP agent: request planning, ACP connection ownership and orchestration.
 *
 * This is the layer between the AgentArts Runtime SDK and `dsh acp`. It has no
 * HTTP knowledge: `server.js` wires it to `/invocations` and `/ping`.
 */

import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk';

import { AcpClient } from './acp-client.js';
import { parseBoolean, resolveConfig } from './config.js';
import {
  GatewayMcpResolver,
  describeMcpServers,
  mergeMcpServers,
  normalizeGatewayConfig,
  normalizeMcpServers,
} from './gateway-mcp.js';
import { PermissionBroker, normalizePermissionConfig } from './permission-broker.js';
import { PromptRun } from './run.js';
import { SessionRegistry, samePath } from './sessions.js';
import {
  SystemPromptStore,
  normalizeSystemPromptMode,
  validateSystemPrompt,
} from './system-prompt.js';
import { AdapterError, InputError } from './protocol.js';

const ACTIONS = {
  prompt: 'prompt',
  invoke: 'prompt',
  chat: 'prompt',
  run: 'prompt',
  list: 'list',
  list_sessions: 'list',
  'list-sessions': 'list',
  sessions: 'list',
  close: 'close',
  close_session: 'close',
  cancel: 'cancel',
  set_config: 'set_config',
  setconfig: 'set_config',
  config: 'set_config',
};

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') {
      return value;
    }
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeAction(value) {
  const raw = String(value ?? 'prompt').trim().toLowerCase();
  return ACTIONS[raw] ?? raw;
}

/**
 * Compare the MCP entry actually mounted on a session with the resolved one.
 *
 * @param {Record<string, any>} mounted
 * @param {Record<string, any>} resolved
 * @returns {boolean}
 */
function sameMcpServer(mounted, resolved) {
  if ((mounted.type ?? 'stdio') !== (resolved.type ?? 'stdio')) {
    return false;
  }
  if (mounted.type === 'http') {
    return mounted.url === resolved.url;
  }
  return (
    mounted.command === resolved.command &&
    JSON.stringify(mounted.args ?? []) === JSON.stringify(resolved.args ?? [])
  );
}

/**
 * Wrap an ACP session-creation failure with redacted gateway context.
 *
 * @param {unknown} error
 * @param {Record<string, any> | null} gateway
 * @param {unknown} [original]
 * @param {string[]} [bridgeLog]
 * @returns {AdapterError}
 */
function gatewayMountError(error, gateway, original, bridgeLog = []) {
  return new AdapterError(`挂载 AgentArts 网关 MCP 失败: ${error?.message ?? error}`, {
    code: 'gateway_mcp_mount_failed',
    statusCode: 502,
    data: {
      gateway,
      bridgeLog,
      acpCode: error?.code ?? null,
      acpData: error?.data ?? null,
      retriedAfterHttpFailure: original !== undefined,
      originalError:
        original === undefined
          ? undefined
          : {
              message: original?.message ?? String(original),
              acpCode: original?.code ?? null,
              acpData: original?.data ?? null,
            },
    },
    cause: error,
  });
}

/**
 * Convert a plain string or an array of content parts to ACP prompt blocks.
 *
 * @param {unknown} content
 * @returns {Array<Record<string, any>>}
 */
function contentToBlocks(content) {
  if (typeof content === 'string') {
    return content === '' ? [] : [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  /** @type {Array<Record<string, any>>} */
  const blocks = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part !== '') {
        blocks.push({ type: 'text', text: part });
      }
      continue;
    }
    if (part === null || typeof part !== 'object') {
      continue;
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image' && typeof part.mimeType === 'string' && typeof part.data === 'string') {
      blocks.push({ type: 'image', mimeType: part.mimeType, data: part.data });
      continue;
    }
    if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const match = typeof url === 'string' ? /^data:([^;]+);base64,(.+)$/s.exec(url) : null;
      if (match !== null) {
        blocks.push({ type: 'image', mimeType: match[1], data: match[2] });
      }
      continue;
    }
    if (part.type === 'resource_link' && typeof part.uri === 'string') {
      blocks.push({ type: 'resource_link', uri: part.uri, ...(typeof part.name === 'string' ? { name: part.name } : {}) });
    }
  }
  return blocks;
}

/**
 * Validate user-supplied ACP content blocks.
 *
 * @param {any[]} blocks
 * @returns {Array<Record<string, any>>}
 */
function validateBlocks(blocks) {
  return blocks.map((block, index) => {
    if (block === null || typeof block !== 'object' || typeof block.type !== 'string') {
      throw new InputError(`prompt[${index}] 必须是带 type 的 ACP 内容块`);
    }
    if (block.type === 'text') {
      if (typeof block.text !== 'string') {
        throw new InputError(`prompt[${index}] 的 text 字段必须是字符串`);
      }
      return { type: 'text', text: block.text };
    }
    if (block.type === 'image') {
      if (typeof block.mimeType !== 'string' || typeof block.data !== 'string') {
        throw new InputError(`prompt[${index}] 的图片需要 mimeType 和 base64 data`);
      }
      return { type: 'image', mimeType: block.mimeType, data: block.data };
    }
    if (block.type === 'resource_link') {
      if (typeof block.uri !== 'string' || block.uri === '') {
        throw new InputError(`prompt[${index}] 的 resource_link 需要 uri`);
      }
      return {
        type: 'resource_link',
        uri: block.uri,
        ...(typeof block.name === 'string' ? { name: block.name } : {}),
      };
    }
    throw new InputError(`prompt[${index}] 的内容类型不受支持: ${block.type}`);
  });
}

/**
 * Extract prompt blocks from the many payload shapes AgentArts clients use.
 *
 * @param {Record<string, any>} payload
 * @returns {Array<Record<string, any>>}
 */
export function parsePromptBlocks(payload) {
  if (Array.isArray(payload.prompt)) {
    return validateBlocks(payload.prompt);
  }
  const direct = firstString(payload.prompt, payload.input, payload.message, payload.query, payload.text);
  if (direct !== null) {
    return [{ type: 'text', text: direct }];
  }
  if (Array.isArray(payload.messages)) {
    for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
      const message = payload.messages[index];
      if (message === null || typeof message !== 'object' || message.role !== 'user') {
        continue;
      }
      const blocks = contentToBlocks(message.content);
      if (blocks.length > 0) {
        return blocks;
      }
    }
  }
  return [];
}

/**
 * Parse and validate one `/invocations` payload.
 *
 * @param {any} payload
 * @param {{ requestId?: string | null, sessionId?: string | null } | null | undefined} context
 * @param {ReturnType<typeof resolveConfig>} config
 * @returns {Record<string, any>} normalized plan
 */
export function parseInvocation(payload, context, config) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new InputError('请求体必须是 JSON 对象');
  }

  const action = normalizeAction(payload.action ?? payload.operation ?? 'prompt');
  const known = new Set(['prompt', 'list', 'close', 'cancel', 'set_config']);
  if (!known.has(action)) {
    throw new InputError(`未知操作: ${action}`, {
      code: 'unknown_action',
      data: { allowed: [...known] },
    });
  }

  const sessionKey = firstString(
    payload.sessionId,
    payload.session_id,
    payload.threadId,
    payload.thread_id,
    payload.conversationId,
    payload.conversation_id,
    context?.sessionId,
  );

  const acpSessionId = firstString(payload.acpSessionId, payload.acp_session_id);
  const requestedCwd = firstString(payload.cwd, payload.workingDirectory, payload.working_directory);
  let cwd = config.defaultCwd;
  if (requestedCwd !== null) {
    if (requestedCwd.includes('\u0000')) {
      throw new InputError('cwd 不能包含 NUL 字符');
    }
    if (config.allowCwdOverride !== true && !samePath(requestedCwd, config.defaultCwd)) {
      throw new InputError(
        `该适配器实例不允许按请求覆盖 cwd（默认 ${config.defaultCwd}）；` +
          '如确需覆盖，请设置 DSH_ACP_ALLOW_CWD_OVERRIDE=1。',
        { code: 'cwd_override_disabled', data: { defaultCwd: config.defaultCwd } },
      );
    }
    cwd = path.resolve(requestedCwd);
  }

  const permissionInput = payload.permission ?? payload.approval ?? payload.permissionMode;
  const permission = normalizePermissionConfig(
    typeof permissionInput === 'string' ? { mode: permissionInput } : (permissionInput ?? {}),
    config.permission,
  );

  const configOptions = Array.isArray(payload.configOptions)
    ? payload.configOptions.filter((item) => item !== null && typeof item === 'object')
    : undefined;

  const model = firstString(payload.model, payload.modelName, payload.model_name) ?? undefined;
  const reasoningEffort =
    firstString(payload.reasoningEffort, payload.reasoning_effort, payload.reasoning?.effort) ?? undefined;

  const rawSystemPrompt =
    payload.systemPrompt ?? payload.system_prompt ?? payload.instructions;
  if (rawSystemPrompt !== undefined && rawSystemPrompt !== null && typeof rawSystemPrompt !== 'string') {
    throw new InputError('systemPrompt 必须是字符串', { code: 'invalid_system_prompt' });
  }
  const systemPrompt =
    typeof rawSystemPrompt === 'string'
      ? rawSystemPrompt.trim() === ''
        ? undefined
        : rawSystemPrompt
      : config.systemPrompt;
  const systemPromptMode = normalizeSystemPromptMode(
    payload.systemPromptMode ?? payload.system_prompt_mode ?? config.systemPromptMode,
  );

  const rawStream = payload.stream;
  const stream =
    rawStream === undefined ? config.defaultStream : parseBoolean(rawStream, config.defaultStream);

  const rawTimeout = Number(payload.timeoutMs ?? payload.promptTimeoutMs ?? config.promptTimeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : config.promptTimeoutMs;
  const rawQueueTimeout = Number(payload.queueTimeoutMs ?? config.queueTimeoutMs);
  const queueTimeoutMs =
    Number.isFinite(rawQueueTimeout) && rawQueueTimeout > 0 ? rawQueueTimeout : config.queueTimeoutMs;

  /** @type {Array<Record<string, any>>} */
  let promptBlocks = [];
  let promptText = '';
  if (action === 'prompt') {
    promptBlocks = parsePromptBlocks(payload);
    if (promptBlocks.length === 0) {
      throw new InputError(
        '缺少用户输入：请提供 prompt / input / message，或在 messages 里放一条 role=user 的消息',
        { code: 'missing_prompt' },
      );
    }
    promptText = promptBlocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
  }

  return {
    action,
    requestId: context?.requestId ?? `req_${randomUUID()}`,
    sessionKey,
    acpSessionId,
    cwd,
    cwdExplicit: requestedCwd !== null,
    resume: payload.resume === undefined ? true : parseBoolean(payload.resume, true),
    resumeStrict:
      payload.resumeStrict === undefined ? false : parseBoolean(payload.resumeStrict, false),
    mcpServers: normalizeMcpServers(payload.mcpServers ?? payload.mcp_servers),
    gateway: normalizeGatewayConfig(
      payload.gateway ?? payload.agentartsGateway ?? payload.agentarts_gateway ?? {},
      config.gateway,
    ),
    config: {
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(configOptions === undefined ? {} : { configOptions }),
    },
    systemPrompt,
    systemPromptMode,
    stream,
    permission,
    timeoutMs,
    queueTimeoutMs,
    includeRaw:
      payload.includeRaw === undefined ? config.includeRaw : parseBoolean(payload.includeRaw, false),
    includeEvents:
      payload.includeEvents === undefined ? false : parseBoolean(payload.includeEvents, false),
    promptBlocks,
    promptText,
    cursor: firstString(payload.cursor) ?? undefined,
    payload,
  };
}

export class DshAcpAgent {
  /** @type {import('./acp-client.js').AcpClient | null} */
  #client = null;
  /** @type {Promise<import('./acp-client.js').AcpClient> | null} */
  #clientPromise = null;
  #disposing = false;
  #info = null;
  /** @type {Error | null} */
  #startupError = null;

  /**
   * @param {Record<string, any>} [options]
   */
  constructor(options = {}) {
    this.config = resolveConfig(options);
    this.logger = this.config.logger;
    this.permissionBroker = new PermissionBroker({
      defaults: this.config.permission,
      logger: this.logger,
    });
    this.gatewayResolver =
      options.gatewayResolver ??
      new GatewayMcpResolver(this.config.gateway, { logger: this.logger.child('gateway') });
    // DSH loads `.env` from its *process* cwd and rejects DSH_* keys there
    // (they are bootstrap-only). Our adapter's .env lives in the project cwd,
    // so run `dsh acp` from an empty private directory every time. Session cwd
    // (the real workspace/sandbox root) is still passed to session/new.
    this.runnerDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-runner-'));
    this.systemPrompts = new SystemPromptStore();
    this.registry = new SessionRegistry({
      clientProvider: () => this.#ensureClient(),
      defaultCwd: this.config.defaultCwd,
      defaultConfig: {
        ...(this.config.model === undefined ? {} : { model: this.config.model }),
        ...(this.config.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: this.config.reasoningEffort }),
      },
      logger: this.logger.child('sessions'),
      ttlMs: this.config.sessionTtlMs,
      maxSessions: this.config.maxSessions,
      queueTimeoutMs: this.config.queueTimeoutMs,
      onSessionClosed: (entry) => {
        this.systemPrompts.remove(entry.acpSessionId);
      },
    });
  }

  /** Last `initialize` result, once connected. */
  get agentInfo() {
    return this.#info;
  }

  /** Connect eagerly (used at startup when `eager` is enabled). */
  async start() {
    try {
      await this.#ensureClient();
      return this.#info;
    } catch (error) {
      this.#startupError = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
  }

  /**
   * Parse one payload into a plan.
   *
   * @param {any} payload
   * @param {{ requestId?: string | null, sessionId?: string | null } | null | undefined} context
   */
  plan(payload, context) {
    return parseInvocation(payload, context, this.config);
  }

  /**
   * Open/resume the ACP session for a prompt plan.
   *
   * @param {Record<string, any>} plan
   */
  async prepare(plan) {
    if (plan.action !== 'prompt') {
      return { plan };
    }

    let mcpServers = plan.mcpServers;
    /** @type {Record<string, any> | null} */
    let gatewayMeta = null;
    /** @type {{ server: Record<string, any>, meta: Record<string, any> } | null} */
    let gatewayResolution = null;
    const gatewayConfig = plan.gateway?.enabled === true ? { ...plan.gateway } : null;
    if (gatewayConfig !== null) {
      // Propagate the runtime's invocation credentials to the gateway unless
      // the caller supplied explicit ones. This is the token AgentGateway
      // issued for the current invocation.
      if (gatewayConfig.accessToken === undefined) {
        const runtimeToken = AgentArtsRuntimeContext.getWorkloadAccessToken();
        if (runtimeToken !== null && runtimeToken !== undefined) {
          gatewayConfig.accessToken = runtimeToken;
        }
      }
      if (gatewayConfig.userId === undefined) {
        const runtimeUserId = AgentArtsRuntimeContext.getUserId();
        if (runtimeUserId !== null && runtimeUserId !== undefined) {
          gatewayConfig.userId = runtimeUserId;
        }
      }
      const resolved = await this.gatewayResolver.resolve(gatewayConfig);
      if (resolved !== null) {
        mcpServers = mergeMcpServers(mcpServers, [resolved.server], this.logger);
        gatewayMeta = resolved.meta;
        gatewayResolution = resolved;
      }
    }

    const openSession = (servers) =>
      this.registry.open({
        key: plan.sessionKey,
        acpSessionId: plan.acpSessionId,
        cwd: plan.cwdExplicit ? plan.cwd : null,
        resume: plan.resume,
        resumeStrict: plan.resumeStrict,
        mcpServers: servers,
        config: plan.config,
      });

    /** @type {Awaited<ReturnType<typeof openSession>> | undefined} */
    let info;
    const bridgeLog = () =>
      (this.#client?.stderrTail ?? [])
        .filter((line) => line.includes('[mcp-sse-bridge]'))
        .slice(-8);
    try {
      info = await openSession(mcpServers);
    } catch (error) {
      if (gatewayMeta !== null && typeof error?.code === 'number') {
        throw gatewayMountError(error, gatewayMeta, undefined, bridgeLog());
      }
      throw error;
    }

    if (gatewayMeta !== null && gatewayResolution !== null) {
      const mounted = info.entry.mcpServers.find(
        (server) =>
          typeof server.name === 'string' &&
          server.name.trim().toLowerCase() === gatewayResolution.server.name.trim().toLowerCase(),
      );
      const applied =
        mounted !== undefined && sameMcpServer(mounted, gatewayResolution.server);
      gatewayMeta = { ...gatewayMeta, applied };
      if (!applied) {
        this.logger.warn(
          `会话 ${info.entry.acpSessionId} 已存在，新的网关 MCP ${gatewayResolution.server.name} 未重新挂载；` +
            'MCP server 列表在会话创建时固定，请使用新的 sessionId。',
        );
      }
    }

    /** @type {Record<string, any> | null} */
    let systemPromptMeta = null;
    if (typeof plan.systemPrompt === 'string' && plan.systemPrompt.trim() !== '') {
      systemPromptMeta = {
        bytes: validateSystemPrompt(plan.systemPrompt),
        applied: true,
        mode: plan.systemPromptMode ?? 'append',
      };
    } else {
      systemPromptMeta = { bytes: 0, applied: false, mode: null };
    }
    return {
      plan: {
        ...plan,
        sessionReused: info.reused,
        sessionResumed: info.resumed,
        resumeError: info.resumeError,
        cwd: info.entry.cwd,
        configOptions: info.configOptions,
        mcpServers: info.entry.mcpServers,
        gatewayMeta,
        systemPromptMeta,
      },
      entry: info.entry,
    };
  }

  /**
   * Build the streaming run for a prepared plan.
   *
   * @param {Awaited<ReturnType<DshAcpAgent['prepare']>>} prepared
   * @returns {AsyncGenerator<Record<string, any>, void, unknown>}
   */
  stream(prepared) {
    const { plan, entry } = prepared;
    if (entry === undefined) {
      return (async function* empty() {
        yield {
          type: 'error',
          code: 'invalid_action',
          message: '该操作不支持流式响应',
          fatal: true,
        };
        yield { type: 'run_finished', stopReason: 'cancelled' };
      })();
    }
    if (this.config.maxRuns > 0 && this.registry.activeRunCount >= this.config.maxRuns) {
      const error = new AdapterError(`并发运行数已达上限 ${this.config.maxRuns}`, {
        code: 'service_busy',
        statusCode: 503,
      });
      return (async function* busy() {
        yield {
          type: 'error',
          code: error.code,
          message: error.message,
          statusCode: error.statusCode,
          fatal: true,
        };
        yield {
          type: 'run_finished',
          runId: null,
          sessionId: plan.sessionKey,
          acpSessionId: entry.acpSessionId,
          stopReason: 'cancelled',
          error: { code: error.code, message: error.message, statusCode: error.statusCode },
        };
      })();
    }
    const client = this.#client;
    if (client === null) {
      throw new AdapterError('ACP 连接尚未建立', { code: 'acp_not_connected', statusCode: 503 });
    }
    return new PromptRun({
      client,
      registry: this.registry,
      entry,
      plan,
      permissionBroker: this.permissionBroker,
      systemPromptStore: this.systemPrompts,
      logger: this.logger.child('run'),
    }).stream();
  }

  /**
   * Run a prepared plan to completion and return its JSON result.
   *
   * @param {Awaited<ReturnType<DshAcpAgent['prepare']>>} prepared
   */
  async invoke(prepared) {
    const { plan, entry } = prepared;
    if (entry === undefined) {
      throw new AdapterError('该操作不支持非流式调用', { code: 'invalid_action', statusCode: 400 });
    }
    if (this.config.maxRuns > 0 && this.registry.activeRunCount >= this.config.maxRuns) {
      throw new AdapterError(`并发运行数已达上限 ${this.config.maxRuns}`, {
        code: 'service_busy',
        statusCode: 503,
      });
    }
    const client = this.#client;
    if (client === null) {
      throw new AdapterError('ACP 连接尚未建立', { code: 'acp_not_connected', statusCode: 503 });
    }
    return new PromptRun({
      client,
      registry: this.registry,
      entry,
      plan,
      permissionBroker: this.permissionBroker,
      systemPromptStore: this.systemPrompts,
      logger: this.logger.child('run'),
    }).collect();
  }

  /**
   * Handle a non-prompt action.
   *
   * @param {Record<string, any>} plan
   */
  async manage(plan) {
    switch (plan.action) {
      case 'list': {
        const result = await this.registry.list({
          ...(plan.cwdExplicit ? { cwd: plan.cwd } : {}),
          ...(plan.cursor === undefined ? {} : { cursor: plan.cursor }),
        });
        return { sessions: result.sessions, nextCursor: result.nextCursor ?? null };
      }
      case 'close': {
        if (plan.sessionKey === null) {
          throw new InputError('close 操作需要 sessionId', { code: 'missing_session_id' });
        }
        return { sessionId: plan.sessionKey, closed: await this.registry.close(plan.sessionKey) };
      }
      case 'cancel': {
        if (plan.sessionKey === null) {
          throw new InputError('cancel 操作需要 sessionId', { code: 'missing_session_id' });
        }
        return { sessionId: plan.sessionKey, cancelled: await this.registry.cancel(plan.sessionKey) };
      }
      case 'set_config': {
        if (plan.sessionKey === null) {
          throw new InputError('set_config 操作需要 sessionId', { code: 'missing_session_id' });
        }
        return {
          sessionId: plan.sessionKey,
          configOptions: await this.registry.setConfig(plan.sessionKey, plan.config),
        };
      }
      default:
        throw new InputError(`未知操作: ${plan.action}`, { code: 'unknown_action' });
    }
  }

  /** Health status reported by `/ping` (matches the SDK's PingStatus values). */
  ping() {
    if (this.config.eager && this.#info === null) {
      if (this.#startupError !== null) {
        return 'Unhealthy';
      }
      return 'Initing';
    }
    return this.registry.activeRunCount > 0 ? 'HealthyBusy' : 'Healthy';
  }

  // --------------------------------------------------------------- internals

  /**
   * Spawn/initialize the ACP child on first use and reuse it afterwards.
   *
   * @returns {Promise<import('./acp-client.js').AcpClient>}
   */
  async #ensureClient() {
    if (this.#client !== null && this.#client.running) {
      return this.#client;
    }
    if (this.#clientPromise !== null) {
      return this.#clientPromise;
    }
    if (this.#disposing) {
      throw new AdapterError('适配器正在关闭', { code: 'shutting_down', statusCode: 503 });
    }

    const client = new AcpClient({
      ...this.config.acp,
      cwd: this.runnerDir,
      env: {
        ...(this.config.acp.env ?? {}),
        DSH_SYSTEM_PROMPT_DIR: this.systemPrompts.dir,
      },
      logger: this.logger.child('acp'),
    });
    client.onNotification('session/update', (params) => this.#routeUpdate(params));
    client.onRequest('session/request_permission', (params) => this.#routePermission(params));
    client.on('closed', (error) => {
      if (this.#client === client) {
        this.#client = null;
      }
      this.#clientPromise = null;
      if (this.#disposing) {
        return;
      }
      this.registry.reset(
        error === null || error === undefined ? 'ACP 连接已断开' : `ACP 连接已断开: ${error.message}`,
      );
      if (error !== null && error !== undefined) {
        this.logger.warn(`ACP 连接关闭: ${error.message}`);
        this.logger.debug(`ACP stderr: ${client.stderrTail.join(' | ')}`);
      }
    });

    this.#clientPromise = (async () => {
      client.start();
      const info = await client.initialize();
      this.#info = info;
      this.#client = client;
      this.#startupError = null;
      this.logger.info(
        `已连接 dsh acp: ${info.agentInfo?.name ?? 'unknown'} v${info.agentInfo?.version ?? '?'}` +
          `（ACP v${info.protocolVersion ?? '?'}）`,
      );
      return client;
    })().catch(async (error) => {
      this.#clientPromise = null;
      this.#startupError = error instanceof Error ? error : new Error(String(error));
      try {
        await client.dispose();
      } catch {
        // Ignore.
      }
      throw new AdapterError(`无法启动 dsh acp: ${error?.message ?? error}`, {
        code: 'acp_start_failed',
        statusCode: 502,
        cause: error,
      });
    });

    return this.#clientPromise;
  }

  /**
   * @param {{ sessionId?: string, update?: any } | null | undefined} params
   */
  #routeUpdate(params) {
    if (params === null || params === undefined) {
      return;
    }
    const entry = this.registry.getByAcpSessionId(params.sessionId);
    const run = entry?.currentRun;
    if (run === null || run === undefined) {
      return;
    }
    try {
      run.pushUpdate(params.update);
    } catch (error) {
      this.logger.warn(`处理 session/update 失败: ${error?.message ?? error}`);
    }
  }

  /**
   * @param {any} params
   */
  async #routePermission(params) {
    if (params === null || params === undefined) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const entry = this.registry.getByAcpSessionId(params.sessionId);
    const run = entry?.currentRun;
    if (run === null || run === undefined) {
      this.logger.warn(`收到无主的权限请求（session=${params.sessionId}），按取消处理`);
      return { outcome: { outcome: 'cancelled' } };
    }
    try {
      return await run.handlePermission(params);
    } catch (error) {
      this.logger.warn(`处理权限请求失败: ${error?.message ?? error}`);
      return { outcome: { outcome: 'cancelled' } };
    }
  }

  /** Close all sessions and terminate the ACP child. */
  async dispose() {
    if (this.#disposing) {
      return;
    }
    this.#disposing = true;
    await this.registry.dispose();
    let client = this.#client;
    if (client === null && this.#clientPromise !== null) {
      client = await this.#clientPromise.catch(() => null);
    }
    this.#client = null;
    this.#clientPromise = null;
    if (client !== null) {
      await client.dispose();
    }
    this.systemPrompts.dispose();
    rmSync(this.runnerDir, { recursive: true, force: true });
  }
}
