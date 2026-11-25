import assert from 'node:assert/strict';
import test from 'node:test';

import { apply } from '../dsh-plugin/assistant-token-stream.mjs';

/**
 * @param {() => void} fn
 * @returns {string}
 */
function captureStdout(fn) {
  const original = process.stdout.write;
  const chunks = [];
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join('');
}

test('token plugin: registers a global assistant-stream listener', () => {
  const handlers = [];
  const previous = process.env.DSH_ACP_TOKEN_STREAM;
  process.env.DSH_ACP_TOKEN_STREAM = '1';
  try {
    apply({
      on(name, handler, options) {
        handlers.push({ name, handler, options });
      },
    });
  } finally {
    process.env.DSH_ACP_TOKEN_STREAM = previous;
  }
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].name, 'agent/assistant-stream');
  assert.deepEqual(handlers[0].options, { global: true });
});

test('token plugin: forwards text and reasoning deltas as ACP updates', () => {
  const handlers = [];
  const previous = process.env.DSH_ACP_TOKEN_STREAM;
  process.env.DSH_ACP_TOKEN_STREAM = '1';
  try {
    apply({
      on(name, handler) {
        handlers.push({ name, handler });
      },
    });
  } finally {
    process.env.DSH_ACP_TOKEN_STREAM = previous;
  }

  const handler = handlers[0].handler;
  const output = captureStdout(() => {
    handler({
      agent: { session: { id: 'sess-1' } },
      frame: {
        type: 'chunk',
        attemptId: 'attempt-1',
        revision: 1,
        index: 0,
        chunk: { type: 'text-delta', index: 0, text: '你' },
      },
    });
    handler({
      agent: { session: { id: 'sess-1' } },
      frame: {
        type: 'chunk',
        attemptId: 'attempt-1',
        revision: 1,
        index: 1,
        chunk: { type: 'reasoning-delta', index: 1, text: '想' },
      },
    });
    // Ignored: empty delta, non-content chunk, lifecycle frame, malformed frame.
    handler({
      agent: { session: { id: 'sess-1' } },
      frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 2, chunk: { type: 'text-delta', index: 2, text: '' } },
    });
    handler({
      agent: { session: { id: 'sess-1' } },
      frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 3, chunk: { type: 'tool-call-delta', index: 3 } },
    });
    handler({ agent: { session: { id: 'sess-1' } }, frame: { type: 'start', attemptId: 'attempt-1', revision: 1 } });
    handler({ agent: null, frame: null });
  });

  const frames = output
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(frames.length, 2);

  assert.equal(frames[0].jsonrpc, '2.0');
  assert.equal(frames[0].method, 'session/update');
  assert.equal(frames[0].params.sessionId, 'sess-1');
  assert.equal(frames[0].params.update.sessionUpdate, 'agent_message_chunk');
  assert.equal(frames[0].params.update.messageId, 'token-attempt-1');
  assert.equal(frames[0].params.update.content.text, '你');
  assert.equal(frames[0].params.update._meta['dsh-acp/token'], true);

  assert.equal(frames[1].params.update.sessionUpdate, 'agent_thought_chunk');
  assert.equal(frames[1].params.update.content.text, '想');
});

test('token plugin: inert unless the adapter enables it', () => {
  const handlers = [];
  const previous = process.env.DSH_ACP_TOKEN_STREAM;
  process.env.DSH_ACP_TOKEN_STREAM = '0';
  try {
    apply({
      on(name, handler) {
        handlers.push({ name, handler });
      },
    });
  } finally {
    process.env.DSH_ACP_TOKEN_STREAM = previous;
  }
  assert.equal(handlers.length, 0);
});
