/**
 * ACP v1 client over stdio.
 *
 * `dsh acp` speaks newline-delimited JSON-RPC 2.0 on stdin/stdout: requests and
 * notifications from the client, `session/update` notifications and
 * `session/request_permission` requests from the agent. This module owns the
 * framing, request/response correlation, reverse-request dispatch and child
 * process lifecycle; everything above it deals in ACP methods only.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';

import { ACP_PROTOCOL_VERSION } from './protocol.js';

/** JSON-RPC / transport error raised by the ACP connection. */
export class AcpError extends Error {
  /**
   * @param {number} code
   * @param {string} message
   * @param {{ data?: unknown, method?: string }} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
    this.data = options.data;
    this.method = options.method;
  }
}

/** Default launch command (`dsh.cmd` on Windows because npm installs a shim). */
function defaultCommand() {
  return process.env.DSH_ACP_COMMAND ?? (process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
}

/**
 * @typedef {object} AcpClientOptions
 * @property {string} [command] executable, defaults to `DSH_ACP_COMMAND` or `dsh`
 * @property {string[]} [args] arguments, defaults to `['acp']`
 * @property {string} [cwd] child process working directory
 * @property {NodeJS.ProcessEnv} [env] child process environment
 * @property {number} [requestTimeoutMs] timeout for non-prompt requests
 * @property {boolean} [verbose] log every protocol frame to stderr
 * @property {import('./logger.js').Logger} [logger]
 */

/**
 * Long-lived `dsh acp` connection.
 *
 * Events:
 * - `stderr` (line: string)
 * - `notification` (message: any)
 * - `closed` (error: Error | null)
 */
export class AcpClient extends EventEmitter {
  /** @type {import('node:child_process').ChildProcess | null} */
  #child = null;
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void, method: string, timer?: NodeJS.Timeout }>} */
  #pending = new Map();
  /** @type {Map<string, (params: any, message: any) => any>} */
  #requestHandlers = new Map();
  /** @type {Map<string, Set<(params: any, message: any) => void>>} */
  #notificationHandlers = new Map();
  /** @type {string[]} */
  #stderrTail = [];
  #nextId = 1;
  #disposed = false;
  #closedError = null;
  #childExited = false;

  /**
   * @param {AcpClientOptions} [options]
   */
  constructor(options = {}) {
    super();
    this.command = options.command ?? defaultCommand();
    this.args = options.args ?? (process.env.DSH_ACP_ARGS ? splitArgs(process.env.DSH_ACP_ARGS) : ['acp']);
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env === undefined || options.env === null ? process.env : { ...process.env, ...options.env };
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.verbose = options.verbose ?? process.env.DSH_ACP_VERBOSE === '1';
    this.logger = options.logger;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.protocolVersion = null;
  }

  /** Whether the child process is currently readable/writable. */
  get running() {
    return this.#child !== null && !this.#closedError && !this.#disposed;
  }

  /** Last lines of stderr, useful when surfacing startup failures. */
  get stderrTail() {
    return [...this.#stderrTail];
  }

  /**
   * Spawn `dsh acp` and wire up stdio framing.
   *
   * @returns {this}
   */
  start() {
    if (this.#child !== null || this.#disposed) {
      throw new AcpError(-32000, this.#disposed ? 'ACP 连接已关闭' : 'ACP 客户端已启动');
    }

    // Windows cannot spawn .cmd shims directly on Node >= 18, so route them
    // through cmd.exe. `shell: true` is avoided because it mangles arguments.
    const viaCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.command);
    const file = viaCmd ? (process.env.ComSpec ?? 'cmd.exe') : this.command;
    const argv = viaCmd ? ['/d', '/s', '/c', this.command, ...this.args] : this.args;

    const child = spawn(file, argv, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#child = child;

    child.on('error', (error) => {
      this.#abort(new AcpError(-32000, `无法启动 ${this.command}: ${error.message}`, { data: { cause: error } }));
    });
    child.stdin?.on('error', (error) => {
      // Writing after the child exited surfaces here; pending requests are
      // already rejected by #abort, so this is only diagnostic.
      this.logger?.debug(`ACP stdin 错误: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      this.#childExited = true;
      if (!this.#disposed && this.#closedError === null) {
        const stderr = this.#stderrTail.length > 0 ? `；stderr: ${this.#stderrTail.at(-1)}` : '';
        this.#abort(
          new AcpError(-32000, `dsh acp 进程退出 (code=${code}, signal=${signal})${stderr}`, {
            data: { code, signal, stderrTail: this.#stderrTail },
          }),
        );
      }
    });

    createInterface({ input: child.stdout }).on('line', (line) => this.#handleLine(line));
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (this.verbose) {
        process.stderr.write(`[dsh-acp] ${line}\n`);
      }
      this.#stderrTail.push(line);
      if (this.#stderrTail.length > 50) {
        this.#stderrTail.shift();
      }
      this.emit('stderr', line);
    });

    return this;
  }

  /**
   * Initialize the ACP session once and cache the advertised capabilities.
   *
   * @returns {Promise<{ protocolVersion: number, agentInfo: any, agentCapabilities: any }>}
   */
  async initialize() {
    const result = await this.request(
      'initialize',
      { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} },
      { timeoutMs: 30_000 },
    );
    this.protocolVersion = result?.protocolVersion ?? null;
    this.agentInfo = result?.agentInfo ?? null;
    this.agentCapabilities = result?.agentCapabilities ?? null;
    return {
      protocolVersion: this.protocolVersion,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
    };
  }

  /**
   * Send a JSON-RPC request and wait for its response.
   *
   * @param {string} method
   * @param {any} params
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  request(method, params, options = {}) {
    if (!this.running) {
      return Promise.reject(this.#closedError ?? new AcpError(-32000, 'ACP 客户端未启动'));
    }
    const id = this.#nextId++;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new AcpError(-32001, `ACP 请求超时: ${method}`, { method }));
        }, timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      }
      this.#pending.set(id, { resolve, reject, method, timer });
      try {
        this.#write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        reject(error);
      }
    });
  }

  /**
   * Send a JSON-RPC notification (no response expected).
   *
   * @param {string} method
   * @param {any} params
   */
  notify(method, params) {
    if (!this.running) {
      throw this.#closedError ?? new AcpError(-32000, 'ACP 客户端未启动');
    }
    this.#write({ jsonrpc: '2.0', method, params });
  }

  /**
   * Register a handler for an agent-to-client request (e.g.
   * `session/request_permission`). The return value is sent as the result.
   *
   * @param {string} method
   * @param {(params: any, message: any) => any} handler
   * @returns {() => void} unregister
   */
  onRequest(method, handler) {
    this.#requestHandlers.set(method, handler);
    return () => {
      if (this.#requestHandlers.get(method) === handler) {
        this.#requestHandlers.delete(method);
      }
    };
  }

  /**
   * Register a handler for a notification method.
   *
   * @param {string} method
   * @param {(params: any, message: any) => void} handler
   * @returns {() => void} unregister
   */
  onNotification(method, handler) {
    let handlers = this.#notificationHandlers.get(method);
    if (handlers === undefined) {
      handlers = new Set();
      this.#notificationHandlers.set(method, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  // ---------------------------------------------------------------- protocol

  /** Create a new ACP session. `cwd` must be absolute. */
  newSession({ cwd, mcpServers = [] }) {
    return this.request('session/new', { cwd, mcpServers });
  }

  /** Resume a persisted session. `cwd` must equal the creation cwd. */
  resumeSession({ sessionId, cwd, mcpServers = [] }) {
    return this.request('session/resume', { sessionId, cwd, mcpServers });
  }

  /** List resumable sessions, optionally filtered by cwd. */
  listSessions({ cwd, cursor } = {}) {
    return this.request('session/list', {
      ...(cwd === undefined ? {} : { cwd }),
      ...(cursor === undefined ? {} : { cursor }),
    });
  }

  /** Change one advertised session config option (model / reasoning_effort). */
  setConfigOption(sessionId, configId, value) {
    return this.request('session/set_config_option', { sessionId, configId, value });
  }

  /** Submit one prompt turn. Resolves when the whole turn (tools included) settles. */
  prompt(sessionId, prompt) {
    return this.request('session/prompt', { sessionId, prompt }, { timeoutMs: 0 });
  }

  /** Cancel the in-flight turn of a session (notification, no response). */
  cancel(sessionId) {
    this.notify('session/cancel', { sessionId });
  }

  /** Close a session: cancels work, flushes persistence, keeps it resumable. */
  closeSession(sessionId) {
    return this.request('session/close', { sessionId });
  }

  // ------------------------------------------------------------------ stdio

  /**
   * @param {any} message
   */
  #write(message) {
    if (this.#child === null || this.#child.stdin === null) {
      throw this.#closedError ?? new AcpError(-32000, 'ACP 子进程不可用');
    }
    if (this.verbose) {
      process.stderr.write(`[acp →] ${JSON.stringify(message)}\n`);
    }
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * @param {string} line
   */
  #handleLine(line) {
    const text = line.trim();
    if (text === '') {
      return;
    }
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      if (this.verbose) {
        process.stderr.write(`[acp] 忽略非 JSON 行: ${text.slice(0, 200)}\n`);
      }
      return;
    }
    if (this.verbose) {
      process.stderr.write(`[acp ←] ${JSON.stringify(message)}\n`);
    }

    // Agent -> client request: method + id, must be answered.
    if (typeof message.method === 'string' && message.id !== undefined) {
      void this.#handleRequest(message);
      return;
    }

    // Agent -> client notification: method, no id.
    if (typeof message.method === 'string') {
      const handlers = this.#notificationHandlers.get(message.method);
      if (handlers !== undefined) {
        for (const handler of [...handlers]) {
          try {
            handler(message.params ?? {}, message);
          } catch (error) {
            this.logger?.warn(`通知处理器异常 (${message.method})`, error);
          }
        }
      }
      this.emit('notification', message);
      return;
    }

    // Response to one of our requests.
    const waiter = this.#pending.get(message.id);
    if (waiter === undefined) {
      return;
    }
    this.#pending.delete(message.id);
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
    }
    if (message.error !== undefined && message.error !== null) {
      waiter.reject(
        new AcpError(
          Number.isInteger(message.error.code) ? message.error.code : -32603,
          message.error.message ?? 'ACP 请求失败',
          { data: message.error.data, method: waiter.method },
        ),
      );
    } else {
      waiter.resolve(message.result);
    }
  }

  /**
   * @param {any} message
   */
  async #handleRequest(message) {
    const handler = this.#requestHandlers.get(message.method) ?? this.#requestHandlers.get('*');
    let response;
    try {
      if (handler === undefined) {
        throw new AcpError(-32601, `未注册的 ACP 方法: ${message.method}`, { method: message.method });
      }
      const result = await handler(message.params ?? {}, message);
      response = { jsonrpc: '2.0', id: message.id, result: result ?? {} };
    } catch (error) {
      response = {
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: Number.isInteger(error?.code) ? error.code : -32603,
          message: String(error?.message ?? error),
        },
      };
    }
    try {
      this.#write(response);
    } catch (error) {
      // The connection can close while a slow permission callback is pending.
      this.logger?.debug(`ACP 响应写入失败 (${message.method}): ${error?.message ?? error}`);
    }
  }

  /**
   * @param {Error} error
   */
  #abort(error) {
    if (this.#closedError !== null) {
      return;
    }
    this.#closedError = error;
    for (const waiter of this.#pending.values()) {
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer);
      }
      waiter.reject(error);
    }
    this.#pending.clear();
    if (this.#child !== null) {
      try {
        this.#child.stdin?.end();
      } catch {
        // The pipe may already be gone; nothing else to do.
      }
    }
    this.emit('closed', error);
  }

  /** Gracefully end the child process (stdin EOF first, then a hard kill). */
  async dispose() {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    const child = this.#child;
    this.#child = null;
    if (child === null) {
      return;
    }

    for (const waiter of this.#pending.values()) {
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer);
      }
      waiter.reject(new AcpError(-32000, 'ACP 连接已关闭'));
    }
    this.#pending.clear();

    if (!this.#childExited) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore.
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // Ignore.
          }
          resolve(undefined);
        }, 5_000);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
    }
    this.emit('closed', null);
  }
}

/**
 * Split a shell-ish argument string (only whitespace, with optional quotes).
 *
 * @param {string} value
 * @returns {string[]}
 */
export function splitArgs(value) {
  const args = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  /** @type {RegExpExecArray | null} */
  let match;
  while ((match = pattern.exec(value)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3]);
  }
  return args;
}
