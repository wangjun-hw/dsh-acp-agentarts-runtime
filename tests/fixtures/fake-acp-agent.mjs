#!/usr/bin/env node
/**
 * Fake ACP agent used by the adapter tests.
 *
 * It implements just enough of ACP v1 to exercise streaming, tool lifecycle,
 * permission reverse requests, cancellation, session reuse/resume and config
 * changes — without a model credential or the real DSH process.
 *
 * Trigger words in the prompt text:
 * - `tool`  emit a tool call and a `session/request_permission` request
 * - `slow`  use long delays between chunks
 * - `fail`  answer `session/prompt` with a JSON-RPC error
 * - `hang`  never settle the prompt until cancelled
 */

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const DELAY_MS = Number(process.env.FAKE_ACP_DELAY_MS ?? '5');
const EMIT_TOKENS = process.env.FAKE_ACP_TOKENS !== '0';
const COMMIT_SUFFIX = process.env.FAKE_ACP_COMMIT_SUFFIX ?? '';
const COMMIT_OVERRIDE = process.env.FAKE_ACP_COMMIT_OVERRIDE ?? null;
const sessions = new Map();
const persisted = new Map();
let sessionSeq = 0;
let outboundId = 1000;
const pending = new Map();

/**
 * @param {any} message
 */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * @param {any} id
 * @param {any} result
 */
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

/**
 * @param {any} id
 * @param {number} code
 * @param {string} message
 */
function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

/**
 * Agent -> client request.
 *
 * @param {string} method
 * @param {any} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
function ask(method, params, signal) {
  return new Promise((resolve, reject) => {
    const id = outboundId++;
    const timer = setTimeout(() => {
      if (pending.delete(id)) {
        reject(new Error(`fake agent: ${method} timed out`));
      }
    }, 15_000);
    const finish = (fn) => (value) => {
      clearTimeout(timer);
      pending.delete(id);
      fn(value);
    };
    pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
    send({ jsonrpc: '2.0', id, method, params });
    if (signal !== undefined) {
      const onAbort = () => {
        if (pending.delete(id)) {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

/**
 * @param {{ model: string, reasoning_effort: string }} config
 */
function configOptions(config) {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: config.model,
      options: [
        { value: '["fake","fake-model"]', name: 'Fake Model' },
        { value: '["fake","fake-large"]', name: 'Fake Large' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: config.reasoning_effort,
      options: [
        { value: 'Off', name: 'Off' },
        { value: 'High', name: 'High' },
      ],
    },
  ];
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitTokens(text) {
  return text.match(/[\s\S]{1,4}/g) ?? [];
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {any} id
 * @param {any} params
 */
async function handlePrompt(id, params) {
  const session = sessions.get(params?.sessionId);
  if (session === undefined) {
    fail(id, -32602, 'Invalid params: unknown session');
    return;
  }
  if (session.prompt !== null) {
    fail(id, -32602, 'Invalid params: session already has an active prompt');
    return;
  }

  const text = (Array.isArray(params.prompt) ? params.prompt : [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n');
  const delay = text.includes('slow') ? 120 : DELAY_MS;
  const controller = new AbortController();
  const active = {
    cancelled: false,
    done: false,
    responded: false,
    controller,
    unblock: null,
  };
  session.prompt = active;

  const notify = (update) => {
    if (active.cancelled || active.done) {
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update } });
  };

  let messageSeq = 0;
  let tokenSeq = 0;
  const nextMessageId = () => `m${++messageSeq}`;

  /**
   * Emit a token-granular update exactly like the real DSH token plugin.
   *
   * @param {string} attemptId
   * @param {'message' | 'thought'} channel
   * @param {string} text
   * @returns {boolean} false when the prompt was cancelled
   */
  const sendToken = (attemptId, channel, text) => {
    if (!EMIT_TOKENS || active.cancelled || active.done) {
      return false;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: session.id,
        update: {
          sessionUpdate: channel === 'thought' ? 'agent_thought_chunk' : 'agent_message_chunk',
          messageId: `token-${attemptId}`,
          content: { type: 'text', text },
          _meta: { 'dsh-acp/token': true, attemptId, index: ++tokenSeq },
        },
      },
    });
    return true;
  };

  /**
   * @param {string} attemptId
   * @param {'message' | 'thought'} channel
   * @param {string} text
   */
  const streamTokens = async (attemptId, channel, text) => {
    if (!EMIT_TOKENS) {
      return;
    }
    for (const piece of splitTokens(text)) {
      if (!sendToken(attemptId, channel, piece)) {
        return;
      }
      await sleep(delay);
    }
  };

  /**
   * @param {'message' | 'thought'} channel
   * @param {string} text
   */
  const sendCommitted = (channel, text) => {
    notify({
      sessionUpdate: channel === 'thought' ? 'agent_thought_chunk' : 'agent_message_chunk',
      messageId: nextMessageId(),
      content: { type: 'text', text },
    });
  };

  try {
    const thoughtText = `thinking about ${text.slice(0, 40)}`;
    await streamTokens('attempt-1', 'thought', thoughtText);
    sendCommitted('thought', thoughtText);
    await sleep(delay);

    const replyText = `echo:${text}`;
    await streamTokens('attempt-1', 'message', replyText);
    sendCommitted(
      'message',
      COMMIT_OVERRIDE !== null ? COMMIT_OVERRIDE : `${replyText}${COMMIT_SUFFIX}`,
    );

    if (text.includes('tool') && !active.cancelled) {
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Write demo file',
        kind: 'edit',
        status: 'pending',
        rawInput: { path: 'demo-output/hello.txt' },
      });
      const options = [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
        { optionId: 'always-1', name: 'Always allow', kind: 'allow_always' },
      ];
      let decision = null;
      try {
        decision = await ask(
          'session/request_permission',
          {
            sessionId: session.id,
            toolCall: { toolCallId: 'call-1', title: 'Write demo file', status: 'pending' },
            options,
          },
          controller.signal,
        );
      } catch {
        // Cancelled or timed out; treat as cancelled below.
      }
      if (active.cancelled) {
        notify({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'failed',
          rawOutput: { cancelled: true },
        });
      } else {
        const selected = decision?.outcome?.outcome === 'selected' ? decision.outcome.optionId : null;
        const rejected = selected === null || String(selected).startsWith('reject');
        notify({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: rejected ? 'failed' : 'completed',
          rawOutput: { optionId: selected, rejected },
        });
        const outcomeText = selected === null ? '(cancelled)' : rejected ? '(rejected)' : '(approved)';
        await streamTokens('attempt-2', 'message', outcomeText);
        sendCommitted('message', outcomeText);
      }
    }

    notify({ sessionUpdate: 'usage_update', used: 42, size: 1000 });

    if (text.includes('hang') && !active.cancelled) {
      await new Promise((resolve) => {
        active.unblock = resolve;
      });
    }

    if (text.includes('fail') && !active.cancelled) {
      active.responded = true;
      fail(id, -32000, 'fake agent: prompt failed on purpose');
      return;
    }

    if (!active.responded) {
      active.responded = true;
      respond(id, { stopReason: active.cancelled ? 'cancelled' : 'end_turn' });
    }
  } catch (error) {
    if (!active.responded) {
      active.responded = true;
      fail(id, -32603, `fake agent error: ${error?.message ?? error}`);
    }
  } finally {
    active.done = true;
    session.prompt = null;
    if (active.unblock !== null) {
      active.unblock();
    }
  }
}

/**
 * @param {any} message
 */
async function handleMessage(message) {
  if (typeof message.method !== 'string') {
    // Response to one of our reverse requests.
    const waiter = pending.get(message.id);
    if (waiter !== undefined) {
      pending.delete(message.id);
      if (message.error !== undefined) {
        waiter.reject(new Error(message.error.message ?? 'reverse request failed'));
      } else {
        waiter.resolve(message.result);
      }
    }
    return;
  }

  const { id, method, params } = message;

  switch (method) {
    case 'initialize':
      respond(id, {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '0.0.1' },
        agentCapabilities: {
          sessionCapabilities: { close: {}, list: {}, resume: {} },
          promptCapabilities: { image: false },
          mcpCapabilities: { http: true, stdio: true },
        },
      });
      return;

    case 'authenticate':
      respond(id, {});
      return;

    case 'session/new': {
      if (typeof params?.cwd !== 'string' || params.cwd === '') {
        fail(id, -32602, 'Invalid params: cwd must be an absolute path');
        return;
      }
      const requestedMcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      const failHttp =
        process.env.FAKE_ACP_FAIL_HTTP_MCP === '1' &&
        requestedMcpServers.some((server) => server?.type === 'http');
      const failStdio =
        process.env.FAKE_ACP_FAIL_STDIO_MCP === '1' &&
        requestedMcpServers.some((server) => server?.type !== 'http');
      if (failHttp || failStdio) {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              details:
                'mcp-client(agentarts-gateway): initial connection or tool synchronization failed',
            },
          },
        });
        return;
      }
      const session = {
        id: `sess-${++sessionSeq}-${randomUUID().slice(0, 8)}`,
        cwd: params.cwd,
        config: { model: '["fake","fake-model"]', reasoning_effort: 'Off' },
        prompt: null,
        mcpServers: requestedMcpServers,
      };
      sessions.set(session.id, session);
      persisted.set(session.id, session);
      respond(id, { sessionId: session.id, configOptions: configOptions(session.config) });
      return;
    }

    case 'session/resume': {
      const existing = persisted.get(params?.sessionId);
      if (existing === undefined) {
        fail(id, -32602, 'Invalid params: unknown session');
        return;
      }
      if (sessions.has(existing.id)) {
        fail(id, -32602, 'Invalid params: session is already active');
        return;
      }
      if (typeof params.cwd === 'string' && params.cwd !== existing.cwd) {
        fail(id, -32602, 'Invalid params: session cwd does not match');
        return;
      }
      existing.prompt = null;
      sessions.set(existing.id, existing);
      respond(id, { configOptions: configOptions(existing.config) });
      return;
    }

    case 'session/list': {
      const list = [...persisted.values()]
        .filter((session) => !sessions.has(session.id))
        .filter((session) => typeof params?.cwd !== 'string' || session.cwd === params.cwd)
        .map((session) => ({
          sessionId: session.id,
          cwd: session.cwd,
          title: 'Fake session',
          updatedAt: new Date().toISOString(),
        }));
      respond(id, { sessions: list, nextCursor: null });
      return;
    }

    case 'session/close': {
      const session = sessions.get(params?.sessionId);
      if (session === undefined) {
        fail(id, -32602, 'Invalid params: unknown session');
        return;
      }
      if (session.prompt !== null) {
        session.prompt.cancelled = true;
        session.prompt.controller.abort();
        if (session.prompt.unblock !== null) {
          session.prompt.unblock();
        }
      }
      sessions.delete(session.id);
      respond(id, {});
      return;
    }

    case 'session/set_config_option': {
      const session = sessions.get(params?.sessionId);
      if (session === undefined) {
        fail(id, -32602, 'Invalid params: unknown session');
        return;
      }
      const configId = params?.configId;
      const allowed = configOptions(session.config).find((option) => option.id === configId);
      if (allowed === undefined) {
        fail(id, -32602, 'Invalid params: unknown session config option');
        return;
      }
      if (!allowed.options.some((option) => option.value === params?.value)) {
        fail(id, -32602, 'Invalid params: invalid config value');
        return;
      }
      session.config[configId] = params.value;
      respond(id, { configOptions: configOptions(session.config) });
      return;
    }

    case 'session/prompt':
      await handlePrompt(id, params);
      return;

    case 'session/cancel': {
      const session = sessions.get(params?.sessionId);
      if (session?.prompt !== null && session?.prompt !== undefined) {
        session.prompt.cancelled = true;
        session.prompt.controller.abort();
        if (session.prompt.unblock !== null) {
          session.prompt.unblock();
        }
      }
      return;
    }

    default:
      if (id !== undefined) {
        fail(id, -32601, `Method not found: ${method}`);
      }
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (text === '') {
    return;
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  void handleMessage(message).catch((error) => {
    process.stderr.write(`fake-acp: ${error?.stack ?? error}\n`);
  });
});
rl.on('close', () => {
  process.exit(0);
});
