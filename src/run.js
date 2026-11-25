/**
 * One prompt turn.
 *
 * The run owns the bridge between four asynchronous worlds:
 *
 * 1. `session/prompt` (one long request that only settles at the end of a turn)
 * 2. `session/update` notifications (push)
 * 3. `session/request_permission` reverse requests (must be answered)
 * 4. the async generator the AgentArts runtime writes to SSE (pull)
 *
 * Events are queued in arrival order and yielded as they come, so text deltas,
 * tool lifecycle updates and approval prompts all stream to the caller while
 * the turn is still running.
 */

import { randomUUID } from 'node:crypto';

import { AsyncQueue, delay } from './async-queue.js';
import { UpdateMapper } from './event-mapper.js';
import { AcpError } from './acp-client.js';
import { describeMcpServers } from './gateway-mcp.js';
import { AdapterError, contentText, decisionFor } from './protocol.js';
import { newPermissionRequestId } from './permission-broker.js';

const TOKEN_META_KEY = 'dsh-acp/token';
const TEXT_CHANNELS = ['message', 'thought'];

/**
 * Identify a token-granular update injected by the DSH plugin.
 *
 * @param {any} update
 * @returns {'message' | 'thought' | null}
 */
function tokenUpdateChannel(update) {
  if (update === null || typeof update !== 'object') {
    return null;
  }
  const meta = update._meta;
  const marked = meta !== null && typeof meta === 'object' && meta[TOKEN_META_KEY] === true;
  const prefixed = typeof update.messageId === 'string' && update.messageId.startsWith('token-');
  if (!marked && !prefixed) {
    return null;
  }
  if (update.sessionUpdate === 'agent_message_chunk') {
    return 'message';
  }
  if (update.sessionUpdate === 'agent_thought_chunk') {
    return 'thought';
  }
  return null;
}

/**
 * Identify a committed text block that the token stream already covered.
 *
 * @param {any} update
 * @returns {'message' | 'thought' | null}
 */
function committedTextChannel(update) {
  if (update === null || typeof update !== 'object') {
    return null;
  }
  if (update.sessionUpdate === 'agent_message_chunk') {
    return 'message';
  }
  if (update.sessionUpdate === 'agent_thought_chunk') {
    return 'thought';
  }
  return null;
}

/**
 * @param {unknown} error
 * @returns {AdapterError}
 */
function toAdapterError(error) {
  if (error instanceof AdapterError) {
    return error;
  }
  if (error instanceof AcpError || typeof error?.code === 'number') {
    return new AdapterError(error?.message ? String(error.message) : 'ACP 请求失败', {
      code: 'acp_error',
      statusCode: 502,
      data: { acpCode: error?.code, data: error?.data },
      cause: error,
    });
  }
  return new AdapterError(error instanceof Error ? error.message : String(error), {
    code: 'internal_error',
    statusCode: 500,
    cause: error,
  });
}

export class PromptRun {
  /**
   * @param {object} options
   * @param {import('./acp-client.js').AcpClient} options.client
   * @param {import('./sessions.js').SessionRegistry} options.registry
   * @param {import('./sessions.js').SessionEntry} options.entry
   * @param {any} options.plan normalized request plan
   * @param {import('./permission-broker.js').PermissionBroker} options.permissionBroker
   * @param {import('./system-prompt.js').SystemPromptStore} [options.systemPromptStore]
   * @param {import('./logger.js').Logger} [options.logger]
   */
  constructor(options) {
    this.client = options.client;
    this.registry = options.registry;
    this.entry = options.entry;
    this.plan = options.plan;
    this.permissionBroker = options.permissionBroker;
    this.systemPromptStore = options.systemPromptStore ?? null;
    this.logger = options.logger;

    this.runId = `run_${randomUUID()}`;
    this.abortController = new AbortController();
    this.mapper = new UpdateMapper({ includeRaw: this.plan.includeRaw });
    /** @type {AsyncQueue<any> | null} */
    this.queue = null;
    this.promptPromise = null;
    this.settled = false;
    this.timedOut = false;
    this.stopReason = null;
    /** @type {NodeJS.Timeout | null} */
    this.graceTimer = null;
    /** @type {{ code: string, message: string, statusCode?: number, data?: unknown } | null} */
    this.error = null;
    this.errorEmitted = false;
    this.text = '';
    this.thought = '';
    /** @type {Map<string, Record<string, any>>} */
    this.toolCalls = new Map();
    /** @type {Map<string, Record<string, any>>} */
    this.permissions = new Map();
    this.usage = null;
    /**
     * Token-stream bookkeeping per channel. The DSH plugin emits real provider
     * token deltas; `dsh-acp` then emits the same text again as one committed
     * block. We stream the tokens and suppress that block, reconciling both
     * views when the turn settles.
     *
     * @type {Record<'message' | 'thought', { active: boolean, tokenText: string, committedText: string, messageId: string | null }>}
     */
    this.tokenState = {
      message: { active: false, tokenText: '', committedText: '', messageId: null },
      thought: { active: false, tokenText: '', committedText: '', messageId: null },
    };
  }

  /**
   * Route one ACP `session/update` into stream events.
   *
   * Token updates are passed through; the later committed block is suppressed
   * once tokens for that channel have been seen, so consumers do not receive
   * the same text twice.
   *
   * @param {any} update
   */
  pushUpdate(update) {
    const tokenChannel = tokenUpdateChannel(update);
    if (tokenChannel !== null) {
      this.#pushTokenUpdate(update, tokenChannel);
      return;
    }

    const committedChannel = committedTextChannel(update);
    if (committedChannel !== null) {
      const state = this.tokenState[committedChannel];
      const text = contentText(update.content);
      this.logger?.debug(
        `committed ${committedChannel} update active=${state.active} chars=${text.length} messageId=${update.messageId}`,
      );
      if (state.active && text !== '') {
        state.committedText += text;
        if (state.messageId === null && typeof update.messageId === 'string') {
          state.messageId = update.messageId;
        }
        return;
      }
    }

    for (const event of this.mapper.push(update)) {
      this.#emit(event);
    }
  }

  /**
   * @param {any} update
   * @param {'message' | 'thought'} channel
   */
  #pushTokenUpdate(update, channel) {
    const state = this.tokenState[channel];
    if (!state.active) {
      state.active = true;
      state.tokenText = '';
      state.committedText = '';
    }
    if (typeof update.messageId === 'string') {
      state.messageId = update.messageId;
    }
    const text = contentText(update.content);
    if (text === '') {
      return;
    }
    state.tokenText += text;
    for (const event of this.mapper.push(update)) {
      this.#emit({ ...event, token: true });
    }
  }

  /**
   * Ensure the token view and DSH's committed view agree before the turn ends.
   *
   * - Identical: nothing to do.
   * - Tokens are a prefix of the committed text (dropped/late frames): append
   *   the missing suffix as a correction delta.
   * - Anything else (abandoned retry, provider divergence): emit a
   *   `text_correction` carrying DSH's committed text so clients can replace
   *   what they rendered.
   *
   * @returns {Array<Record<string, any>>}
   */
  #reconcileTokens() {
    /** @type {Array<Record<string, any>>} */
    const events = [];
    for (const channel of TEXT_CHANNELS) {
      const state = this.tokenState[channel];
      if (!state.active || state.committedText === '') {
        continue;
      }
      this.logger?.debug(
        `reconcile ${channel}: token=${state.tokenText.length} committed=${state.committedText.length}`,
      );
      if (state.committedText === state.tokenText) {
        continue;
      }
      if (state.tokenText !== '' && state.committedText.startsWith(state.tokenText)) {
        const suffix = state.committedText.slice(state.tokenText.length);
        if (suffix !== '') {
          const event = {
            type: 'text_delta',
            channel,
            delta: suffix,
            messageId: state.messageId,
            token: true,
            correction: true,
          };
          this.#record(event);
          events.push(event);
        }
        continue;
      }
      const event = {
        type: 'text_correction',
        channel,
        text: state.committedText,
        messageId: state.messageId,
        reason: state.tokenText.startsWith(state.committedText)
          ? 'token_exceeds_commit'
          : 'token_commit_mismatch',
      };
      this.#record(event);
      events.push(event);
    }
    return events;
  }

  /**
   * Answer one `session/request_permission`.
   *
   * Called by the agent's reverse-request handler. The returned value is sent
   * back to `dsh acp` as the JSON-RPC result.
   *
   * @param {any} params
   * @returns {Promise<{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }>}
   */
  async handlePermission(params) {
    const requestId = newPermissionRequestId();
    const options = Array.isArray(params?.options) ? params.options : [];
    const toolCall = params?.toolCall ?? null;
    const timeoutMs = this.plan.permission?.timeoutMs ?? this.plan.timeoutMs;
    const expiresAt = new Date(Date.now() + Math.max(timeoutMs, 0)).toISOString();

    this.#emit({
      type: 'permission_request',
      requestId,
      sessionId: this.entry.key,
      acpSessionId: this.entry.acpSessionId,
      toolCall,
      options,
      expiresAt,
      request: { sessionId: this.entry.acpSessionId, toolCall, options },
    });

    /** @type {any} */
    let result;
    try {
      result = await this.permissionBroker.decide({
        requestId,
        request: params,
        sessionKey: this.entry.key,
        acpSessionId: this.entry.acpSessionId,
        config: this.plan.permission,
        signal: this.abortController.signal,
      });
    } catch (error) {
      this.logger?.warn(`权限审批异常: ${error?.message ?? error}`);
      result = {
        ...decisionFor('cancel', options),
        source: 'fallback',
        error: { code: 'permission_internal_error', message: error?.message ?? String(error) },
      };
    }

    this.#emit({
      type: 'permission_resolved',
      requestId,
      decision: result.decision,
      optionId: result.optionId ?? null,
      source: result.source,
      elapsedMs: result.elapsedMs,
      ...(result.error === undefined ? {} : { error: result.error }),
    });

    return result.response;
  }

  /**
   * Stream the turn as runtime events.
   *
   * Events yielded:
   * `session_ready`, `run_started`, `text_start`, `text_delta` (token-sized when
   * the DSH token plugin is active; `token: true`), `text_end`, `text_correction`,
   * `content`, `tool_call`, `tool_call_update`, `usage`, `permission_request`,
   * `permission_resolved`, `config_option_update`, `session_info`, ...,
   * `run_finished`; `error` on failure.
   *
   * @returns {AsyncGenerator<Record<string, any>, void, unknown>}
   */
  async *stream() {
    /** @type {(() => void) | null} */
    let release = null;
    try {
      release = await this.registry.acquire(this.entry, { timeoutMs: this.plan.queueTimeoutMs });
    } catch (error) {
      const adapterError = toAdapterError(error);
      yield this.#errorEvent(adapterError);
      yield this.#finishedEvent(adapterError);
      if (release !== null) {
        release();
      }
      return;
    }

    const entry = this.entry;
    const queue = new AsyncQueue();
    this.queue = queue;
    entry.currentRun = this;
    const startedAt = Date.now();
    /** @type {NodeJS.Timeout | undefined} */
    let timeoutTimer;
    let finished = false;

    try {
      // The per-session queue is held now, so this file cannot race with
      // another turn of the same session. DSH reads it lazily when it assembles
      // the system prompt for this turn.
      if (this.systemPromptStore !== null) {
        try {
          if (typeof this.plan.systemPrompt === 'string' && this.plan.systemPrompt.trim() !== '') {
            this.systemPromptStore.write(
              entry.acpSessionId,
              this.plan.systemPrompt,
              this.plan.systemPromptMode ?? 'append',
            );
          } else {
            this.systemPromptStore.remove(entry.acpSessionId);
          }
        } catch (error) {
          const adapterError = toAdapterError(error);
          yield this.#errorEvent(adapterError);
          yield this.#finishedEvent(adapterError);
          return;
        }
      }
      this.#emit({
        type: 'session_ready',
        sessionId: entry.key,
        acpSessionId: entry.acpSessionId,
        cwd: entry.cwd,
        configOptions: entry.configOptions,
        reused: this.plan.sessionReused === true,
        resumed: this.plan.sessionResumed === true,
        resumeError: this.plan.resumeError ?? null,
        ephemeral: entry.ephemeral,
        mcpServers: describeMcpServers(entry.mcpServers),
        gateway: this.plan.gatewayMeta ?? null,
        systemPrompt: this.plan.systemPromptMeta ?? null,
      });
      this.#emit({
        type: 'run_started',
        runId: this.runId,
        requestId: this.plan.requestId,
        sessionId: entry.key,
        acpSessionId: entry.acpSessionId,
      });

      this.logger?.info(
        `prompt 开始 session=${entry.acpSessionId} requestId=${this.plan.requestId} cwd=${entry.cwd}`,
      );
      this.promptPromise = this.client.prompt(entry.acpSessionId, this.plan.promptBlocks);
      this.promptPromise.then(
        (result) => {
          this.settled = true;
          queue.push({ __runEnd: true, result });
        },
        (error) => {
          this.settled = true;
          queue.fail(error);
        },
      );

      if (Number.isFinite(this.plan.timeoutMs) && this.plan.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => this.#onTimeout(queue), this.plan.timeoutMs);
        if (typeof timeoutTimer.unref === 'function') {
          timeoutTimer.unref();
        }
      }

      while (true) {
        const next = await queue.next();
        if (next.done) {
          break;
        }
        const item = next.value;
        if (item.__runEnd === true) {
          this.stopReason =
            typeof item.result?.stopReason === 'string' ? item.result.stopReason : 'end_turn';
          break;
        }
        yield item;
      }

      for (const event of this.#reconcileTokens()) {
        yield event;
      }
      for (const event of this.mapper.finish()) {
        yield event;
      }

      if (this.stopReason === null) {
        this.stopReason = this.timedOut ? 'cancelled' : 'end_turn';
      }
      this.logger?.info(
        `prompt 结束 session=${entry.acpSessionId} stopReason=${this.stopReason} duration=${Date.now() - startedAt}ms`,
      );
      yield this.#finishedEvent(null, startedAt);
      finished = true;
    } catch (error) {
      const adapterError = toAdapterError(error);
      if (!this.errorEmitted) {
        this.error = {
          code: adapterError.code,
          message: adapterError.message,
          statusCode: adapterError.statusCode,
          data: adapterError.data,
        };
        yield this.#errorEvent(adapterError);
      }
      this.logger?.warn(`prompt 失败 session=${entry.acpSessionId}: ${adapterError.message}`);
      yield this.#finishedEvent(adapterError, startedAt);
      finished = true;
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (this.graceTimer !== null) {
        clearTimeout(this.graceTimer);
        this.graceTimer = null;
      }
      // Unblock any pending permission callback; the ACP request still gets a
      // `cancelled` response.
      this.abortController.abort(new Error('run finished'));
      if (!this.settled && this.promptPromise !== null) {
        try {
          this.client.cancel(entry.acpSessionId);
        } catch {
          // The child may already be gone.
        }
        await Promise.race([this.promptPromise.catch(() => undefined), delay(5_000)]);
      }
      entry.currentRun = null;
      entry.lastUsedAt = Date.now();
      if (this.systemPromptStore !== null) {
        try {
          this.systemPromptStore.remove(entry.acpSessionId);
        } catch (error) {
          this.logger?.warn(`清理系统提示词失败 session=${entry.acpSessionId}: ${error?.message ?? error}`);
        }
      }
      this.queue = null;
      release?.();
      if (finished === false) {
        this.logger?.debug(`prompt 流提前结束 session=${entry.acpSessionId}`);
      }
      if (entry.ephemeral) {
        try {
          await this.registry.closeEntry(entry);
        } catch (error) {
          this.logger?.debug(`关闭临时会话失败: ${error?.message ?? error}`);
        }
      }
    }
  }

  /**
   * Consume the stream and return one JSON result (non-stream mode).
   *
   * @returns {Promise<Record<string, any>>}
   */
  async collect() {
    /** @type {Array<Record<string, any>>} */
    const events = [];
    for await (const event of this.stream()) {
      events.push(event);
    }
    const finish = events.findLast((event) => event.type === 'run_finished');
    if (finish === undefined) {
      throw new AdapterError('运行未正常结束', { code: 'run_incomplete', statusCode: 500 });
    }
    if (finish.error !== undefined) {
      throw new AdapterError(finish.error.message ?? '运行失败', {
        code: finish.error.code ?? 'run_failed',
        statusCode: finish.error.statusCode ?? 502,
        data: { ...finish.error.data, events: this.plan.includeEvents === true ? events : undefined },
      });
    }
    return {
      output: this.text,
      thought: this.thought,
      stopReason: finish.stopReason,
      sessionId: finish.sessionId,
      acpSessionId: finish.acpSessionId,
      cwd: finish.cwd,
      requestId: finish.requestId,
      runId: finish.runId,
      configOptions: this.entry.configOptions,
      mcpServers: describeMcpServers(this.entry.mcpServers),
      gateway: this.plan.gatewayMeta ?? null,
      systemPrompt: this.plan.systemPromptMeta ?? null,
      toolCalls: [...this.toolCalls.values()],
      permissions: [...this.permissions.values()],
      usage: this.usage,
      ...(this.plan.includeEvents === true ? { events } : {}),
    };
  }

  // --------------------------------------------------------------- internals

  /**
   * @param {AdapterError} error
   */
  #errorEvent(error) {
    return {
      type: 'error',
      code: error.code,
      message: error.message,
      statusCode: error.statusCode,
      ...(error.data === undefined ? {} : { data: error.data }),
      fatal: true,
    };
  }

  /**
   * @param {AdapterError | null} error
   * @param {number} [startedAt]
   */
  #finishedEvent(error, startedAt) {
    const stopReason = this.timedOut
      ? 'cancelled'
      : error !== null
        ? 'cancelled'
        : (this.stopReason ?? 'end_turn');
    return {
      type: 'run_finished',
      runId: this.runId,
      requestId: this.plan.requestId,
      sessionId: this.entry.key,
      acpSessionId: this.entry.acpSessionId,
      cwd: this.entry.cwd,
      stopReason,
      durationMs: startedAt === undefined ? 0 : Date.now() - startedAt,
      ...(error === null && this.error === null
        ? {}
        : {
            error:
              error === null
                ? this.error
                : {
                    code: error.code,
                    message: error.message,
                    statusCode: error.statusCode,
                    ...(error.data === undefined ? {} : { data: error.data }),
                  },
          }),
    };
  }

  /**
   * @param {AsyncQueue<any>} queue
   */
  #onTimeout(queue) {
    this.timedOut = true;
    const error = new AdapterError(`prompt 超时（${this.plan.timeoutMs}ms）`, {
      code: 'prompt_timeout',
      statusCode: 504,
    });
    this.error = { code: error.code, message: error.message, statusCode: error.statusCode };
    this.errorEmitted = true;
    this.#emit({
      type: 'error',
      code: error.code,
      message: error.message,
      statusCode: error.statusCode,
      fatal: true,
    });
    try {
      this.client.cancel(this.entry.acpSessionId);
    } catch {
      // Ignore: the prompt failure below is what matters.
    }
    this.abortController.abort(error);
    this.graceTimer = setTimeout(() => queue.fail(error), 5_000);
    if (typeof this.graceTimer.unref === 'function') {
      this.graceTimer.unref();
    }
  }

  /**
   * Record an event and forward it to the consumer.
   *
   * @param {Record<string, any>} event
   */
  #emit(event) {
    this.#record(event);
    this.queue?.push(event);
  }

  /**
   * @param {Record<string, any>} event
   */
  #record(event) {
    switch (event.type) {
      case 'text_delta':
        if (event.channel === 'thought') {
          this.thought += event.delta;
        } else if (event.channel === 'message') {
          this.text += event.delta;
        }
        return;

      case 'text_correction':
        if (event.channel === 'thought') {
          this.thought = event.text;
        } else if (event.channel === 'message') {
          this.text = event.text;
        }
        return;

      case 'tool_call':
      case 'tool_call_update': {
        const key = String(event.toolCallId ?? '');
        const current = this.toolCalls.get(key) ?? { toolCallId: event.toolCallId };
        for (const field of ['title', 'name', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput']) {
          if (event[field] !== undefined) {
            current[field] = event[field];
          }
        }
        this.toolCalls.set(key, current);
        return;
      }

      case 'usage':
        this.usage = {
          used: event.used,
          size: event.size,
          ...(event.cost === undefined ? {} : { cost: event.cost }),
        };
        return;

      case 'config_option_update':
        if (Array.isArray(event.configOptions)) {
          this.entry.configOptions = event.configOptions;
        }
        return;

      case 'permission_request':
        this.permissions.set(event.requestId, {
          requestId: event.requestId,
          toolCall: event.toolCall,
          options: event.options,
          requestedAt: new Date().toISOString(),
        });
        return;

      case 'permission_resolved': {
        const current = this.permissions.get(event.requestId) ?? { requestId: event.requestId };
        current.decision = event.decision;
        current.optionId = event.optionId;
        current.source = event.source;
        current.elapsedMs = event.elapsedMs;
        if (event.error !== undefined) {
          current.error = event.error;
        }
        this.permissions.set(event.requestId, current);
        return;
      }

      case 'error':
        this.error = {
          code: event.code,
          message: event.message,
          statusCode: event.statusCode,
          data: event.data,
        };
        return;

      default:
        return;
    }
  }
}
