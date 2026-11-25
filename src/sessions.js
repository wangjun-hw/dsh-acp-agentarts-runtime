/**
 * ACP session registry.
 *
 * One `dsh acp` connection can host many independent sessions, so the adapter
 * keeps a single child process and maps each AgentArts session id to one ACP
 * session. Sessions are reused across invocations, resumed from disk after a
 * cold start when possible, serialized with a queue (ACP allows one prompt per
 * session at a time) and reaped after an idle TTL.
 */

import path from 'node:path';

import { randomUUID } from 'node:crypto';

import { SessionError } from './protocol.js';
import { describeConfigOptions, resolveConfigValue } from './protocol.js';

/** Default idle time before a session is closed (30 minutes). */
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * @typedef {object} SessionConfig
 * @property {string} [model]
 * @property {string} [reasoningEffort]
 * @property {Array<{ configId?: string, id?: string, value: unknown }>} [configOptions]
 */

/**
 * @typedef {object} SessionEntry
 * @property {string} key
 * @property {string} acpSessionId
 * @property {string} cwd
 * @property {any[]} configOptions
 * @property {number} createdAt
 * @property {number} lastUsedAt
 * @property {boolean} busy
 * @property {boolean} closed
 * @property {boolean} ephemeral
 * @property {Array<{ resolve: (release: () => void) => void, reject: (error: Error) => void, timer?: NodeJS.Timeout, signal?: AbortSignal, onAbort?: () => void }>} queue
 * @property {any} currentRun
 * @property {Record<string, unknown>} applied
 * @property {any[]} mcpServers
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export class SessionRegistry {
  /** @type {Map<string, SessionEntry>} */
  #sessions = new Map();
  /** @type {Map<string, Promise<any>>} */
  #opening = new Map();
  /** @type {NodeJS.Timeout | null} */
  #reaper = null;
  #disposed = false;

  /**
   * @param {object} options
   * @param {() => Promise<import('./acp-client.js').AcpClient>} options.clientProvider
   * @param {string} options.defaultCwd
   * @param {SessionConfig} [options.defaultConfig]
   * @param {import('./logger.js').Logger} [options.logger]
   * @param {number} [options.ttlMs]
   * @param {number} [options.maxSessions]
   * @param {number} [options.queueTimeoutMs]
   * @param {number} [options.reapIntervalMs]
   */
  constructor(options) {
    this.clientProvider = options.clientProvider;
    this.defaultCwd = options.defaultCwd;
    this.defaultConfig = options.defaultConfig ?? {};
    this.logger = options.logger;
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    this.maxSessions = options.maxSessions ?? 50;
    this.queueTimeoutMs = options.queueTimeoutMs ?? 60_000;
    this.reapIntervalMs = options.reapIntervalMs ?? 60_000;
    this.onSessionClosed = options.onSessionClosed ?? null;
    this.#startReaper();
  }

  /** Number of sessions currently holding a prompt slot. */
  get activeRunCount() {
    let count = 0;
    for (const entry of this.#sessions.values()) {
      if (entry.busy) {
        count += 1;
      }
    }
    return count;
  }

  /** Number of live session entries. */
  get size() {
    return this.#sessions.size;
  }

  /**
   * Return the entry for an AgentArts session key, if any.
   *
   * @param {string} key
   * @returns {SessionEntry | undefined}
   */
  get(key) {
    return this.#sessions.get(key);
  }

  /**
   * @param {string} acpSessionId
   * @returns {SessionEntry | undefined}
   */
  getByAcpSessionId(acpSessionId) {
    for (const entry of this.#sessions.values()) {
      if (entry.acpSessionId === acpSessionId) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * Open or reuse the ACP session for one AgentArts invocation.
   *
   * @param {object} request
   * @param {string | null} request.key AgentArts session id (`null` = ephemeral)
   * @param {string | null} [request.acpSessionId] explicit ACP session id to resume
   * @param {string | null} [request.cwd]
   * @param {boolean} [request.resume]
   * @param {boolean} [request.resumeStrict] fail instead of creating a new session
   * @param {any[]} [request.mcpServers]
   * @param {SessionConfig} [request.config]
   * @returns {Promise<{
   *   entry: SessionEntry,
   *   reused: boolean,
   *   resumed: boolean,
   *   resumeError: { code: string, message: string } | null,
   *   configOptions: any[],
   * }>}
   */
  async open(request) {
    if (this.#disposed) {
      throw new SessionError('适配器正在关闭', { code: 'shutting_down', statusCode: 503 });
    }

    const ephemeral = (request.key === null || request.key === undefined) && (request.acpSessionId === null || request.acpSessionId === undefined);
    const key = request.key ?? request.acpSessionId ?? `ephemeral_${randomUUID()}`;
    const requestedCwd = typeof request.cwd === 'string' && request.cwd !== '' ? path.resolve(request.cwd) : null;

    const existing = this.#sessions.get(key);
    if (existing !== undefined && !existing.closed) {
      if (requestedCwd !== null && !samePath(existing.cwd, requestedCwd)) {
        throw new SessionError(
          `会话 ${key} 的工作目录是 ${existing.cwd}，与本次请求的 ${requestedCwd} 不一致；` +
            'ACP 会话不能在运行中切换 cwd，请改用新的会话 ID。',
          {
            code: 'session_cwd_mismatch',
            statusCode: 409,
            data: { sessionId: key, cwd: existing.cwd, requestedCwd },
          },
        );
      }
      existing.lastUsedAt = Date.now();
      if (request.config !== undefined) {
        existing.configOptions = await this.#applyConfig(existing, request.config);
      }
      return {
        entry: existing,
        reused: true,
        resumed: false,
        resumeError: null,
        configOptions: existing.configOptions,
      };
    }
    if (existing?.closed) {
      this.#sessions.delete(key);
    }

    // Two first-time requests for the same session id must not create two ACP
    // sessions: single-flight the creation, then let the loser reuse it.
    const inflight = this.#opening.get(key);
    if (inflight !== undefined) {
      await inflight;
      return this.open(request);
    }

    const creation = this.#createSession({ request, key, ephemeral, requestedCwd });
    this.#opening.set(key, creation);
    try {
      return await creation;
    } finally {
      this.#opening.delete(key);
    }
  }

  /**
   * Create (or resume) and register a session. Callers must hold the per-key
   * single-flight slot.
   *
   * @param {object} input
   * @param {any} input.request
   * @param {string} input.key
   * @param {boolean} input.ephemeral
   * @param {string | null} input.requestedCwd
   * @returns {Promise<any>}
   */
  async #createSession(input) {
    const { request, key, ephemeral, requestedCwd } = input;
    const resolvedCwd = requestedCwd ?? path.resolve(this.defaultCwd);
    await this.#ensureCapacity();
    const client = await this.clientProvider();

    /** @type {{ code: string, message: string } | null} */
    let resumeError = null;
    /** @type {SessionEntry | null} */
    let entry = null;
    let resumed = false;

    const resumeId = request.acpSessionId ?? (request.key !== null && request.key !== undefined && UUID_PATTERN.test(key) ? key : null);
    if (resumeId !== null && request.resume !== false) {
      try {
        const result = await client.resumeSession({ sessionId: resumeId, cwd: resolvedCwd, mcpServers: request.mcpServers ?? [] });
        entry = this.#createEntry({
          key,
          acpSessionId: resumeId,
          cwd: resolvedCwd,
          configOptions: result?.configOptions ?? [],
          ephemeral,
          mcpServers: request.mcpServers ?? [],
        });
        resumed = true;
        this.logger?.info(`已恢复 ACP 会话 ${resumeId}（cwd=${resolvedCwd}）`);
      } catch (error) {
        const info = { code: error?.code ?? 'resume_failed', message: error?.message ?? String(error) };
        if (request.resumeStrict === true) {
          throw new SessionError(`恢复会话 ${resumeId} 失败: ${info.message}`, {
            code: 'session_resume_failed',
            statusCode: 409,
            data: info,
          });
        }
        resumeError = info;
        this.logger?.warn(`恢复 ACP 会话 ${resumeId} 失败，将新建会话: ${info.message}`);
      }
    }

    if (entry === null) {
      const result = await client.newSession({ cwd: resolvedCwd, mcpServers: request.mcpServers ?? [] });
      const acpSessionId = result?.sessionId;
      if (typeof acpSessionId !== 'string' || acpSessionId === '') {
        throw new SessionError('ACP session/new 未返回 sessionId', {
          code: 'session_create_failed',
          statusCode: 502,
          data: result,
        });
      }
      entry = this.#createEntry({
        key,
        acpSessionId,
        cwd: resolvedCwd,
        configOptions: result?.configOptions ?? [],
        ephemeral,
        mcpServers: request.mcpServers ?? [],
      });
      this.logger?.info(
        `已创建 ACP 会话 ${acpSessionId}（key=${ephemeral ? '(ephemeral)' : key}, cwd=${resolvedCwd}）`,
      );
    }

    const config = { ...this.defaultConfig, ...(request.config ?? {}) };
    try {
      entry.configOptions = await this.#applyConfig(entry, config);
    } catch (error) {
      // Do not leak a live ACP session that the registry does not know about.
      try {
        await client.closeSession(entry.acpSessionId);
      } catch {
        // Best effort.
      }
      throw error;
    }
    if (this.#disposed) {
      try {
        await client.closeSession(entry.acpSessionId);
      } catch {
        // Best effort.
      }
      throw new SessionError('适配器正在关闭', { code: 'shutting_down', statusCode: 503 });
    }
    this.#sessions.set(key, entry);
    return {
      entry,
      reused: false,
      resumed,
      resumeError,
      configOptions: entry.configOptions,
    };
  }

  /**
   * Acquire the single prompt slot of a session.
   *
   * @param {SessionEntry} entry
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<() => void>} release function (idempotent)
   */
  acquire(entry, options = {}) {
    if (entry.closed) {
      return Promise.reject(
        new SessionError(`会话 ${entry.key} 已关闭`, { code: 'session_closed', statusCode: 409 }),
      );
    }
    const timeoutMs = options.timeoutMs ?? this.queueTimeoutMs;
    return new Promise((resolve, reject) => {
      /** @type {any} */
      const job = { resolve, reject };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        job.timer = setTimeout(() => {
          removeJob(entry, job);
          reject(
            new SessionError(
              `会话 ${entry.key} 正在执行另一轮请求，排队等待超过 ${timeoutMs}ms`,
              { code: 'session_busy', statusCode: 409, data: { sessionId: entry.key } },
            ),
          );
        }, timeoutMs);
        if (typeof job.timer.unref === 'function') {
          job.timer.unref();
        }
      }
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          if (job.timer !== undefined) {
            clearTimeout(job.timer);
          }
          reject(new SessionError('请求已取消', { code: 'request_aborted', statusCode: 499 }));
          return;
        }
        job.signal = options.signal;
        job.onAbort = () => {
          if (job.timer !== undefined) {
            clearTimeout(job.timer);
          }
          removeJob(entry, job);
          reject(new SessionError('请求已取消', { code: 'request_aborted', statusCode: 499 }));
        };
        options.signal.addEventListener('abort', job.onAbort, { once: true });
      }
      entry.queue.push(job);
      this.#pump(entry);
    });
  }

  /**
   * Cancel the in-flight turn of a session.
   *
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async cancel(key) {
    const entry = this.#sessions.get(key);
    if (entry === undefined) {
      return false;
    }
    const client = await this.clientProvider();
    client.cancel(entry.acpSessionId);
    return true;
  }

  /**
   * Close and forget one session (the persisted record stays resumable).
   *
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async close(key) {
    const entry = this.#sessions.get(key);
    if (entry === undefined) {
      return false;
    }
    return this.closeEntry(entry);
  }

  /**
   * @param {SessionEntry} entry
   * @returns {Promise<boolean>}
   */
  async closeEntry(entry) {
    if (entry.closed) {
      return false;
    }
    entry.closed = true;
    this.#sessions.delete(entry.key);
    this.#rejectQueue(entry, new SessionError(`会话 ${entry.key} 已关闭`, { code: 'session_closed' }));
    try {
      this.onSessionClosed?.(entry);
    } catch (error) {
      this.logger?.warn(`会话关闭回调失败: ${error?.message ?? error}`);
    }
    try {
      const client = await this.clientProvider();
      await client.closeSession(entry.acpSessionId);
      this.logger?.info(`已关闭 ACP 会话 ${entry.acpSessionId}`);
    } catch (error) {
      this.logger?.warn(`关闭 ACP 会话 ${entry.acpSessionId} 失败: ${error?.message ?? error}`);
    }
    return true;
  }

  /**
   * Apply a config change to an existing session (management action).
   *
   * @param {string} key
   * @param {SessionConfig} config
   * @returns {Promise<any[]>} the full config state
   */
  async setConfig(key, config) {
    const entry = this.#sessions.get(key);
    if (entry === undefined) {
      throw new SessionError(`未知会话: ${key}`, {
        code: 'unknown_session',
        statusCode: 404,
        data: { sessionId: key },
      });
    }
    entry.configOptions = await this.#applyConfig(entry, config);
    entry.lastUsedAt = Date.now();
    return entry.configOptions;
  }

  /**
   * List persisted, resumable sessions known to DSH.
   *
   * @param {{ cwd?: string, cursor?: string }} [options]
   */
  async list(options = {}) {
    const client = await this.clientProvider();
    const result = await client.listSessions(options);
    return {
      sessions: Array.isArray(result?.sessions) ? result.sessions : [],
      nextCursor: result?.nextCursor ?? null,
    };
  }

  /** Close every idle session whose TTL expired. */
  async reap() {    const now = Date.now();
    const expired = [];
    for (const entry of this.#sessions.values()) {
      if (!entry.busy && now - entry.lastUsedAt >= this.ttlMs) {
        expired.push(entry);
      }
    }
    for (const entry of expired) {
      this.logger?.debug(`回收空闲会话 ${entry.acpSessionId}（空闲 ${now - entry.lastUsedAt}ms）`);
      await this.closeEntry(entry);
    }
  }

  /**
   * Forget all sessions after the ACP child died: they belong to a dead
   * connection and cannot be reused.
   *
   * @param {string} reason
   */
  reset(reason) {
    for (const entry of this.#sessions.values()) {
      entry.closed = true;
      try {
        this.onSessionClosed?.(entry);
      } catch {
        // Best effort.
      }
      this.#rejectQueue(entry, new SessionError(reason, { code: 'acp_connection_closed' }));
    }
    this.#sessions.clear();
  }

  /** Close all sessions and stop the reaper (the ACP process is disposed by the caller). */
  async dispose() {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    if (this.#reaper !== null) {
      clearInterval(this.#reaper);
      this.#reaper = null;
    }
    const entries = [...this.#sessions.values()];
    for (const entry of entries) {
      entry.closed = true;
      this.#rejectQueue(entry, new SessionError('适配器正在关闭', { code: 'shutting_down' }));
    }
    this.#sessions.clear();
    // Closing stdin makes `dsh acp` cancel in-flight work and flush persistence
    // for every session, so there is no need to round-trip session/close here.
  }

  // --------------------------------------------------------------- internals

  /**
   * @param {object} values
   * @returns {SessionEntry}
   */
  #createEntry(values) {
    const now = Date.now();
    return {
      key: values.key,
      acpSessionId: values.acpSessionId,
      cwd: values.cwd,
      configOptions: values.configOptions ?? [],
      createdAt: now,
      lastUsedAt: now,
      busy: false,
      closed: false,
      ephemeral: values.ephemeral === true,
      queue: [],
      currentRun: null,
      applied: {},
      mcpServers: values.mcpServers ?? [],
    };
  }

  /**
   * @param {SessionEntry} entry
   * @param {SessionConfig} config
   * @returns {Promise<any[]>}
   */
  async #applyConfig(entry, config) {
    const pairs = [];
    const model = config.model;
    const reasoning = config.reasoningEffort;
    if (typeof model === 'string' && model !== '') {
      pairs.push({ configId: 'model', value: model });
    }
    if (typeof reasoning === 'string' && reasoning !== '') {
      pairs.push({ configId: 'reasoning_effort', value: reasoning });
    }
    for (const item of config.configOptions ?? []) {
      const configId = item?.configId ?? item?.id;
      if (typeof configId === 'string' && item.value !== undefined) {
        pairs.push({ configId, value: item.value });
      }
    }
    if (pairs.length === 0) {
      return entry.configOptions;
    }

    const client = await this.clientProvider();
    let configOptions = entry.configOptions;
    for (const pair of pairs) {
      if (entry.applied[pair.configId] === pair.value) {
        continue;
      }
      const value = resolveConfigValue(configOptions, pair.configId, pair.value);
      const result = await client.setConfigOption(entry.acpSessionId, pair.configId, value);
      configOptions = Array.isArray(result?.configOptions) ? result.configOptions : configOptions;
      entry.applied[pair.configId] = value;
      this.logger?.info(
        `会话 ${entry.acpSessionId} 配置 ${pair.configId}=${String(value)}（${describeConfigOptions(configOptions)}）`,
      );
    }
    return configOptions;
  }

  /** Enforce the configured session limit by closing the least recently used idle session. */
  async #ensureCapacity() {
    if (this.#sessions.size < this.maxSessions) {
      return;
    }
    const idle = [...this.#sessions.values()]
      .filter((entry) => !entry.busy && !entry.closed)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (idle === undefined) {
      throw new SessionError(
        `会话数已达上限 ${this.maxSessions}，且没有可回收的空闲会话`,
        { code: 'session_limit', statusCode: 503, data: { maxSessions: this.maxSessions } },
      );
    }
    await this.closeEntry(idle);
  }

  /**
   * @param {SessionEntry} entry
   */
  #pump(entry) {
    if (entry.busy || entry.closed || entry.queue.length === 0) {
      return;
    }
    entry.busy = true;
    const job = /** @type {any} */ (entry.queue.shift());
    if (job.timer !== undefined) {
      clearTimeout(job.timer);
    }
    if (job.signal !== undefined && job.onAbort !== undefined) {
      job.signal.removeEventListener('abort', job.onAbort);
    }
    job.resolve(() => {
      if (entry.busy) {
        entry.busy = false;
      }
      setImmediate(() => this.#pump(entry));
    });
  }

  /**
   * @param {SessionEntry} entry
   * @param {Error} error
   */
  #rejectQueue(entry, error) {
    for (const job of entry.queue.splice(0)) {
      if (job.timer !== undefined) {
        clearTimeout(job.timer);
      }
      if (job.signal !== undefined && job.onAbort !== undefined) {
        job.signal.removeEventListener('abort', job.onAbort);
      }
      job.reject(error);
    }
  }

  #startReaper() {
    this.#reaper = setInterval(() => {
      void this.reap().catch((error) => {
        this.logger?.warn(`会话回收失败: ${error?.message ?? error}`);
      });
    }, this.reapIntervalMs);
    if (typeof this.#reaper.unref === 'function') {
      this.#reaper.unref();
    }
  }
}

/**
 * @param {SessionEntry} entry
 * @param {any} job
 */
function removeJob(entry, job) {
  const index = entry.queue.indexOf(job);
  if (index !== -1) {
    entry.queue.splice(index, 1);
  }
}
