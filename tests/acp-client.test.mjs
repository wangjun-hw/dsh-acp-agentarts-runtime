import assert from 'node:assert/strict';
import test from 'node:test';

import { AcpClient, AcpError } from '../src/acp-client.js';
import { silentLogger, fakeAgentPath } from './helpers.mjs';

/**
 * @returns {AcpClient}
 */
function createClient() {
  return new AcpClient({
    command: process.execPath,
    args: [fakeAgentPath],
    env: { FAKE_ACP_TOKENS: '0' },
    logger: silentLogger,
  });
}

test('ACP client: initialize and session lifecycle', async (t) => {
  const client = createClient().start();
  t.after(async () => {
    await client.dispose();
  });

  const info = await client.initialize();
  assert.equal(info.protocolVersion, 1);
  assert.equal(info.agentInfo.name, 'fake-acp');
  assert.ok(info.agentCapabilities.sessionCapabilities.resume);

  const created = await client.newSession({ cwd: process.cwd() });
  assert.match(created.sessionId, /^sess-/);
  assert.equal(created.configOptions.length, 2);
  assert.equal(created.configOptions[0].id, 'model');

  await client.setConfigOption(created.sessionId, 'reasoning_effort', 'High');
  const listed = await client.listSessions({ cwd: process.cwd() });
  assert.ok(Array.isArray(listed.sessions));

  await client.closeSession(created.sessionId);
  const resumed = await client.resumeSession({ sessionId: created.sessionId, cwd: process.cwd() });
  assert.equal(resumed.configOptions[1].currentValue, 'High');
});

test('ACP client: streams session/update notifications', async (t) => {
  const client = createClient().start();
  t.after(async () => {
    await client.dispose();
  });
  await client.initialize();
  const { sessionId } = await client.newSession({ cwd: process.cwd() });

  /** @type {any[]} */
  const updates = [];
  client.onNotification('session/update', (params) => updates.push(params.update));

  const result = await client.prompt(sessionId, [{ type: 'text', text: 'hello acp' }]);
  assert.equal(result.stopReason, 'end_turn');
  assert.ok(updates.some((update) => update.sessionUpdate === 'agent_thought_chunk'));
  assert.ok(updates.some((update) => update.sessionUpdate === 'agent_message_chunk'));
  const text = updates
    .filter((update) => update.sessionUpdate === 'agent_message_chunk')
    .map((update) => update.content.text)
    .join('');
  assert.equal(text, 'echo:hello acp');
  assert.ok(updates.some((update) => update.sessionUpdate === 'usage_update'));
});

test('ACP client: answers reverse permission requests', async (t) => {
  const client = createClient().start();
  t.after(async () => {
    await client.dispose();
  });
  await client.initialize();
  const { sessionId } = await client.newSession({ cwd: process.cwd() });

  /** @type {any[]} */
  const requests = [];
  client.onRequest('session/request_permission', (params) => {
    requests.push(params);
    return { outcome: { outcome: 'selected', optionId: 'allow-1' } };
  });
  /** @type {any[]} */
  const updates = [];
  client.onNotification('session/update', (params) => updates.push(params.update));

  const result = await client.prompt(sessionId, [{ type: 'text', text: 'please use a tool' }]);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolCall.toolCallId, 'call-1');
  assert.ok(requests[0].options.some((option) => option.kind === 'allow_once'));
  const done = updates.find(
    (update) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed',
  );
  assert.ok(done, 'tool_call_update completed should be emitted');
});

test('ACP client: cancel settles a hanging prompt', async (t) => {
  const client = createClient().start();
  t.after(async () => {
    await client.dispose();
  });
  await client.initialize();
  const { sessionId } = await client.newSession({ cwd: process.cwd() });

  const prompt = client.prompt(sessionId, [{ type: 'text', text: 'hang please' }]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  client.cancel(sessionId);
  const result = await prompt;
  assert.equal(result.stopReason, 'cancelled');
});

test('ACP client: surfaces JSON-RPC errors', async (t) => {
  const client = createClient().start();
  t.after(async () => {
    await client.dispose();
  });
  await client.initialize();
  const { sessionId } = await client.newSession({ cwd: process.cwd() });

  await assert.rejects(
    () => client.prompt(sessionId, [{ type: 'text', text: 'fail now' }]),
    (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, -32000);
      assert.match(error.message, /prompt failed/);
      return true;
    },
  );
});
