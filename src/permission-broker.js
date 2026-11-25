/**
 * Permission approval broker.
 *
 * ACP permission requests are agent-to-client JSON-RPC requests
 * (`session/request_permission`). The adapter forwards each one to the
 * configured approval channel and translates the answer back into an ACP
 * outcome:
 *
 * - `policy`  : decide automatically (allow / reject / cancel)
 * - `hook`    : call an in-process async function (per server or per request)
 * - `callback`: POST the request to a user-provided HTTP endpoint and use its
 *               JSON response
 *
 * A timeout, transport failure, invalid answer or cancellation falls back to a
 * configurable safe decision (`cancel` by default), and the fallback is
 * reported in the `permission_resolved` stream event.
 */

import { randomUUID } from 'node:crypto';

import {
  AdapterError,
  PERMISSION_MODES,
  decisionFor,
  normalizePermissionDecision,
  selectPermissionOption,
} from './protocol.js';

/** Default time a callback may take to answer (5 minutes). */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;

/**
 * @typedef {object} PermissionConfig
 * @property {'callback' | 'allow' | 'reject' | 'cancel'} mode
 * @property {string | null} callbackUrl
 * @property {Record<string, string>} headers
 * @property {number} timeoutMs
 * @property {'allow' | 'reject' | 'cancel'} fallback
 * @property {(request: any, context: { signal?: AbortSignal }) => any} [onRequest]
 */

/**
 * Whether a value is one of the supported permission modes.
 *
 * @param {unknown} value
 * @returns {value is PermissionConfig['mode']}
 */
export function isPermissionMode(value) {
  return typeof value === 'string' && PERMISSION_MODES.includes(/** @type {any} */ (value));
}

/**
 * Normalize permission options from a payload / environment.
 *
 * @param {any} input
 * @param {Partial<PermissionConfig>} [defaults]
 * @returns {PermissionConfig}
 */
export function normalizePermissionConfig(input, defaults = {}) {
  const record = input !== null && typeof input === 'object' ? input : {};
  const mode = record.mode ?? record.permissionMode ?? defaults.mode ?? 'callback';
  if (!isPermissionMode(mode)) {
    throw new AdapterError(`不支持的权限模式: ${String(mode)}`, {
      code: 'invalid_permission_mode',
      statusCode: 400,
      data: { allowed: PERMISSION_MODES },
    });
  }

  const callbackUrl = record.callbackUrl ?? record.callbackURL ?? record.url ?? record.webhook ?? defaults.callbackUrl ?? null;
  if (callbackUrl !== null && typeof callbackUrl !== 'string') {
    throw new AdapterError('permission.callbackUrl 必须是字符串', {
      code: 'invalid_permission_callback',
      statusCode: 400,
    });
  }

  const headers = {
    ...(defaults.headers ?? {}),
    ...(record.headers !== null && typeof record.headers === 'object' ? record.headers : {}),
  };

  const timeoutMs = Number(record.timeoutMs ?? record.timeout ?? defaults.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
  const fallback = record.fallback ?? defaults.fallback ?? 'cancel';
  if (!['allow', 'reject', 'cancel'].includes(fallback)) {
    throw new AdapterError('permission.fallback 只能是 allow / reject / cancel', {
      code: 'invalid_permission_fallback',
      statusCode: 400,
    });
  }

  return {
    mode,
    callbackUrl: callbackUrl ?? null,
    headers: /** @type {Record<string, string>} */ (headers),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_APPROVAL_TIMEOUT_MS,
    fallback: /** @type {'allow' | 'reject' | 'cancel'} */ (fallback),
    onRequest: typeof record.onRequest === 'function' ? record.onRequest : defaults.onRequest,
  };
}

/**
 * Permission broker shared by all sessions of one ACP connection.
 */
export class PermissionBroker {
  /**
   * @param {object} [options]
   * @param {Partial<PermissionConfig>} [options.defaults]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {import('./logger.js').Logger} [options.logger]
   */
  constructor(options = {}) {
    this.defaults = normalizePermissionConfig({}, options.defaults ?? {});
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
  }

  /**
   * Decide one permission request.
   *
   * @param {object} input
   * @param {string} input.requestId stable id exposed in stream events/callbacks
   * @param {any} input.request raw ACP params ({ sessionId, toolCall, options })
   * @param {string | null} input.sessionKey AgentArts-side session id
   * @param {string | null} input.acpSessionId ACP session id
   * @param {Partial<PermissionConfig>} [input.config] per-request override
   * @param {AbortSignal} [input.signal] aborted when the run is cancelled
   * @returns {Promise<{
   *   decision: 'allow' | 'reject' | 'cancel',
   *   optionId: string | null,
   *   option: any,
   *   response: { outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } },
   *   source: 'policy' | 'callback' | 'hook' | 'fallback' | 'aborted',
   *   error?: { code: string, message: string },
   *   elapsedMs: number
   * }>}
   */
  async decide(input) {
    const started = Date.now();
    const options = Array.isArray(input.request?.options) ? input.request.options : [];
    const config = normalizePermissionConfig(input.config ?? {}, this.defaults);

    if (config.mode !== 'callback') {
      const decision = decisionFor(config.mode, options);
      return { ...decision, source: 'policy', elapsedMs: Date.now() - started };
    }

    if (typeof config.onRequest === 'function') {
      return this.#decideWithHook(input, config, options, started);
    }

    if (config.callbackUrl === null) {
      return this.#fallback(options, config, started, {
        code: 'permission_callback_not_configured',
        message:
          '权限模式为 callback，但没有提供 callbackUrl / onPermissionRequest；请在请求中传 permission.callbackUrl，或设置 DSH_ACP_APPROVAL_CALLBACK_URL。',
      });
    }

    return this.#decideWithCallback(input, config, options, started);
  }

  /**
   * @param {any} input
   * @param {PermissionConfig} config
   * @param {any[]} options
   * @param {number} started
   */
  async #decideWithHook(input, config, options, started) {
    try {
      const answer = await config.onRequest(
        {
          requestId: input.requestId,
          sessionId: input.sessionKey,
          acpSessionId: input.acpSessionId,
          toolCall: input.request?.toolCall ?? null,
          options,
        },
        { signal: input.signal },
      );
      const decision = normalizePermissionDecision(answer, options);
      if (decision === null) {
        return this.#fallback(options, config, started, {
          code: 'permission_invalid_answer',
          message: '权限回调返回了无法识别的决定',
        });
      }
      return { ...decision, source: 'hook', elapsedMs: Date.now() - started };
    } catch (error) {
      return this.#fallback(options, config, started, {
        code: error?.code ?? 'permission_hook_failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * @param {any} input
   * @param {PermissionConfig} config
   * @param {any[]} options
   * @param {number} started
   */
  async #decideWithCallback(input, config, options, started) {
    const callbackUrl = config.callbackUrl;
    if (callbackUrl === null) {
      return this.#fallback(options, config, started, {
        code: 'permission_callback_not_configured',
        message: '缺少权限回调地址',
      });
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(callbackUrl);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        throw new Error(`不支持的协议 ${parsedUrl.protocol}`);
      }
    } catch (error) {
      return this.#fallback(options, config, started, {
        code: 'permission_callback_invalid',
        message: `权限回调地址无效: ${callbackUrl} (${error instanceof Error ? error.message : String(error)})`,
      });
    }

    const createdAt = Date.now();
    const expiresAt = new Date(createdAt + config.timeoutMs).toISOString();
    const body = {
      type: 'dsh-acp/permission_request',
      requestId: input.requestId,
      sessionId: input.sessionKey,
      acpSessionId: input.acpSessionId,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt,
      toolCall: input.request?.toolCall ?? null,
      options,
      request: {
        sessionId: input.acpSessionId,
        toolCall: input.request?.toolCall ?? null,
        options,
      },
    };

    const controller = new AbortController();
    let timedOut = false;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    if (config.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, config.timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    }
    const onRunAbort = () => controller.abort();
    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        controller.abort();
      } else {
        input.signal.addEventListener('abort', onRunAbort, { once: true });
      }
    }

    try {
      this.logger?.debug(`权限审批回调: ${parsedUrl.href} requestId=${input.requestId}`);
      const response = await this.fetchImpl(parsedUrl.href, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-dsh-acp-request-id': input.requestId,
          ...config.headers,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw Object.assign(new Error(`回调返回 HTTP ${response.status}: ${text.slice(0, 300)}`), {
          code: 'permission_callback_http_error',
        });
      }
      const answer = parseCallbackAnswer(text);
      const decision = normalizePermissionDecision(answer, options);
      if (decision === null) {
        throw Object.assign(new Error(`回调响应无法识别: ${text.slice(0, 300)}`), {
          code: 'permission_callback_invalid_answer',
        });
      }
      this.logger?.debug(
        `权限审批结果: ${decision.decision} option=${decision.optionId ?? 'cancelled'} requestId=${input.requestId}`,
      );
      return { ...decision, source: 'callback', elapsedMs: Date.now() - started };
    } catch (error) {
      if (input.signal?.aborted) {
        const decision = decisionFor('cancel', options);
        return {
          ...decision,
          source: 'aborted',
          error: { code: 'permission_aborted', message: '运行已取消，权限审批中止' },
          elapsedMs: Date.now() - started,
        };
      }
      return this.#fallback(options, config, started, {
        code: timedOut
          ? 'permission_callback_timeout'
          : error?.code ?? 'permission_callback_failed',
        message: timedOut
          ? `权限审批回调超时（${config.timeoutMs}ms）`
          : error instanceof Error
            ? error.message
            : String(error),
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      input.signal?.removeEventListener('abort', onRunAbort);
    }
  }

  /**
   * @param {any[]} options
   * @param {PermissionConfig} config
   * @param {number} started
   * @param {{ code: string, message: string }} error
   */
  #fallback(options, config, started, error) {
    this.logger?.warn(`权限请求回退到 ${config.fallback}: ${error.message}`);
    const decision = fallbackDecision(config.fallback, options);
    return {
      ...decision,
      source: 'fallback',
      error,
      elapsedMs: Date.now() - started,
    };
  }
}

/**
 * @param {'allow' | 'reject' | 'cancel'} fallback
 * @param {any[]} options
 */
export function fallbackDecision(fallback, options) {
  if (fallback === 'allow') {
    return selectPermissionOption(options, 'allow') === null
      ? decisionFor('cancel', options)
      : decisionFor('allow', options);
  }
  if (fallback === 'reject') {
    return selectPermissionOption(options, 'reject') === null
      ? decisionFor('cancel', options)
      : decisionFor('reject', options);
  }
  return decisionFor('cancel', options);
}

/**
 * Parse a callback body: JSON, or a bare keyword such as `allow`.
 *
 * @param {string} text
 * @returns {unknown}
 */
export function parseCallbackAnswer(text) {
  const trimmed = text.trim();
  if (trimmed === '') {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

/**
 * Build a stable permission request id.
 *
 * @returns {string}
 */
export function newPermissionRequestId() {
  return `perm_${randomUUID()}`;
}
