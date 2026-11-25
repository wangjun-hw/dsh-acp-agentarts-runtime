import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { apply } from '../dsh-plugin/system-prompt-injector.mjs';
import {
  MAX_SYSTEM_PROMPT_BYTES,
  SystemPromptStore,
  normalizeSystemPromptMode,
} from '../src/system-prompt.js';

test('system prompt store: writes text and mode per session', () => {
  const store = new SystemPromptStore();
  try {
    const bytes = store.write('sess-1', 'You are careful.\n你好。', 'replace');
    assert.equal(bytes, Buffer.byteLength('You are careful.\n你好。', 'utf8'));
    const parsed = JSON.parse(readFileSync(store.fileFor('sess-1'), 'utf8'));
    assert.deepEqual(parsed, { text: 'You are careful.\n你好。', mode: 'replace' });
    store.remove('sess-1');
    assert.throws(() => readFileSync(store.fileFor('sess-1')), { code: 'ENOENT' });
    store.remove('sess-1'); // idempotent

    assert.throws(() => store.write('sess-2', '   '), /不能为空/);
    assert.throws(
      () => store.write('sess-2', 'x'.repeat(MAX_SYSTEM_PROMPT_BYTES + 1)),
      (error) => error.code === 'system_prompt_too_large',
    );
    assert.throws(
      () => store.write('sess-2', 'hello', 'bogus'),
      (error) => error.code === 'invalid_system_prompt_mode',
    );
  } finally {
    store.dispose();
  }
});

test('system prompt modes: aliases and defaults', () => {
  assert.equal(normalizeSystemPromptMode(undefined), 'append');
  assert.equal(normalizeSystemPromptMode('add'), 'append');
  assert.equal(normalizeSystemPromptMode('override'), 'replace');
  assert.equal(normalizeSystemPromptMode('replaceAll'), 'replace-all');
  assert.equal(normalizeSystemPromptMode('complete'), 'replace-all');
});

test('system prompt injector: append, replace and replace-all assembly', async () => {
  const store = new SystemPromptStore();
  const handlers = [];
  const previous = process.env.DSH_SYSTEM_PROMPT_DIR;
  process.env.DSH_SYSTEM_PROMPT_DIR = store.dir;
  try {
    apply({
      on(name, handler, options) {
        handlers.push({ name, handler, options });
      },
    });
  } finally {
    if (previous === undefined) {
      delete process.env.DSH_SYSTEM_PROMPT_DIR;
    } else {
      process.env.DSH_SYSTEM_PROMPT_DIR = previous;
    }
  }

  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].name, 'system-prompt/assemble');
  assert.deepEqual(handlers[0].options, { prepend: true });

  const assembly = () => ({
    sections: [
      { name: 'harness:identity', text: 'HARNESS' },
      { name: 'deployment:persona-prefix', text: 'GLOBAL_PERSONA' },
      { name: 'guidance', text: 'GUIDANCE' },
    ],
    contexts: [
      { name: 'required-context', required: true },
      { name: 'optional-context' },
    ],
    variables: {},
  });
  const context = { agent: { session: { id: 'sess-1' } } };
  const run = () =>
    handlers[0].handler(assembly(), context, () => Promise.resolve(assembly()));
  const names = (result) => result.sections.map((section) => section.name);
  const text = (result, name) =>
    result.sections.find((section) => section.name === name)?.text;

  store.write('sess-1', 'CUSTOM', 'append');
  let result = await run();
  assert.deepEqual(names(result), [
    'harness:identity',
    'deployment:persona-prefix',
    'deployment:agent-system-prompt',
    'guidance',
  ]);
  assert.equal(text(result, 'deployment:persona-prefix'), 'GLOBAL_PERSONA');
  assert.equal(text(result, 'deployment:agent-system-prompt'), 'CUSTOM');

  store.write('sess-1', 'CUSTOM', 'replace');
  result = await run();
  assert.deepEqual(names(result), [
    'harness:identity',
    'deployment:agent-system-prompt',
    'guidance',
  ]);
  assert.equal(text(result, 'deployment:agent-system-prompt'), 'CUSTOM');

  store.write('sess-1', 'CUSTOM', 'replace-all');
  result = await run();
  assert.deepEqual(names(result), ['deployment:agent-system-prompt']);
  assert.equal(text(result, 'deployment:agent-system-prompt'), 'CUSTOM');
  assert.deepEqual(result.contexts.map((entry) => entry.name), ['required-context']);

  store.remove('sess-1');
  result = await run();
  assert.deepEqual(names(result), [
    'harness:identity',
    'deployment:persona-prefix',
    'guidance',
  ]);

  store.dispose();
});
