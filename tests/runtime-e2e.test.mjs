import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { AdapterError } from '../src/protocol.js';
import { collectEvents, startAdapter, startApprovalServer } from './helpers.mjs';

/**
 * @param {any[]} events
 * @param {string} type
 */
function ofType(events, type) {
  return events.filter((event) => event.type === type);
}

test('runtime: dsh child runs in an isolated temp cwd and cleans it up', async (t) => {
  const adapter = await startAdapter();
  const runner = adapter.agent.runnerDir;
  assert.equal(typeof runner, 'string');
  assert.notEqual(path.resolve(runner), path.resolve(process.cwd()));
  assert.equal(existsSync(runner), true);
  await adapter.close();
  assert.equal(existsSync(runner), false);
});

test('runtime: SSE stream exposes text, tool lifecycle and approval callback', async (t) => {
  const approval = await startApprovalServer(() => ({ decision: 'allow_once' }));
  const adapter = await startAdapter();
  t.after(async () => {
    await adapter.close();
    await approval.close();
  });

  const response = await adapter.post(
    '/invocations',
    {
      prompt: 'hello tool',
      sessionId: 'agentarts-session-1',
      permission: { mode: 'callback', callbackUrl: approval.url },
    },
    { 'x-hw-agentarts-session-id': 'agentarts-session-1' },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

  const events = await collectEvents(response);
  const sessionReady = ofType(events, 'session_ready')[0];
  assert.ok(sessionReady, 'session_ready should be the first event');
  assert.equal(sessionReady.type, 'session_ready');
  assert.match(sessionReady.acpSessionId, /^sess-/);
  assert.equal(sessionReady.sessionId, 'agentarts-session-1');
  assert.equal(sessionReady.reused, false);

  assert.equal(ofType(events, 'run_started').length, 1);
  assert.ok(ofType(events, 'text_delta').some((event) => event.channel === 'thought'));
  const messageDeltas = ofType(events, 'text_delta').filter((event) => event.channel === 'message');
  const text = messageDeltas.map((event) => event.delta).join('');
  assert.equal(text, 'echo:hello tool(approved)');
  assert.ok(messageDeltas.length > 2, 'token streaming should produce many small deltas');
  assert.ok(messageDeltas.some((event) => event.token === true), 'token deltas must be marked');
  assert.equal(ofType(events, 'text_correction').length, 0);

  const permissionRequest = ofType(events, 'permission_request')[0];
  assert.ok(permissionRequest, 'permission_request should be streamed');
  assert.equal(permissionRequest.toolCall.toolCallId, 'call-1');
  assert.ok(permissionRequest.options.some((option) => option.kind === 'allow_once'));
  assert.equal(permissionRequest.sessionId, 'agentarts-session-1');

  const permissionResolved = ofType(events, 'permission_resolved')[0];
  assert.equal(permissionResolved.requestId, permissionRequest.requestId);
  assert.equal(permissionResolved.decision, 'allow');
  assert.equal(permissionResolved.source, 'callback');

  assert.ok(ofType(events, 'tool_call').some((event) => event.toolCallId === 'call-1'));
  assert.ok(
    ofType(events, 'tool_call_update').some(
      (event) => event.toolCallId === 'call-1' && event.status === 'completed',
    ),
  );
  assert.ok(ofType(events, 'usage').some((event) => event.used === 42));

  const finished = ofType(events, 'run_finished')[0];
  assert.equal(finished.stopReason, 'end_turn');
  assert.equal(finished.error, undefined);
  assert.equal(ofType(events, 'error').length, 0);

  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0].requestId, permissionRequest.requestId);
  assert.equal(approval.requests[0].sessionId, 'agentarts-session-1');
  assert.equal(approval.requests[0].acpSessionId, sessionReady.acpSessionId);
  assert.equal(approval.requests[0].toolCall.toolCallId, 'call-1');
});

test('runtime: session header reuses the same ACP session', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const headers = { 'x-hw-agentarts-session-id': 'reuse-me' };
  const first = await collectEvents(
    await adapter.post('/invocations', { prompt: 'first', permission: { mode: 'allow' } }, headers),
  );
  const second = await collectEvents(
    await adapter.post('/invocations', { prompt: 'second', permission: { mode: 'allow' } }, headers),
  );

  const firstReady = ofType(first, 'session_ready')[0];
  const secondReady = ofType(second, 'session_ready')[0];
  assert.equal(firstReady.reused, false);
  assert.equal(secondReady.reused, true);
  assert.equal(secondReady.acpSessionId, firstReady.acpSessionId);
  assert.equal(secondReady.sessionId, 'reuse-me');
});

test('runtime: policy reject turns the tool call into a failure', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'use a tool',
      sessionId: 'reject-me',
      permission: { mode: 'reject' },
    }),
  );

  const resolved = ofType(events, 'permission_resolved')[0];
  assert.equal(resolved.decision, 'reject');
  assert.equal(resolved.source, 'policy');
  assert.ok(
    ofType(events, 'tool_call_update').some(
      (event) => event.toolCallId === 'call-1' && event.status === 'failed',
    ),
  );
  const text = ofType(events, 'text_delta')
    .filter((event) => event.channel === 'message')
    .map((event) => event.delta)
    .join('');
  assert.ok(text.endsWith('(rejected)'));
  assert.equal(ofType(events, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: non-stream JSON result and validation errors', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const response = await adapter.post('/invocations', {
    prompt: 'hello json',
    sessionId: 'json-session',
    stream: false,
    permission: { mode: 'allow' },
    model: 'Fake Large',
    reasoningEffort: 'High',
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  const body = await response.json();
  assert.equal(body.stopReason, 'end_turn');
  assert.equal(body.output, 'echo:hello json');
  assert.equal(body.sessionId, 'json-session');
  assert.match(body.acpSessionId, /^sess-/);
  const modelOption = body.configOptions.find((option) => option.id === 'model');
  assert.equal(modelOption.currentValue, '["fake","fake-large"]');
  const reasoningOption = body.configOptions.find((option) => option.id === 'reasoning_effort');
  assert.equal(reasoningOption.currentValue, 'High');
  assert.ok(Array.isArray(body.toolCalls));
  assert.equal(body.error, undefined);

  const invalid = await adapter.post('/invocations', { prompt: '' });
  assert.equal(invalid.status, 400);
  const errorBody = await invalid.json();
  assert.equal(errorBody.error.code, 'missing_prompt');

  const unknown = await adapter.post('/invocations', { action: 'explode' });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error.code, 'unknown_action');
});

test('runtime: list / close management actions', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const created = await (
    await adapter.post('/invocations', {
      prompt: 'management',
      sessionId: 'mgmt-session',
      stream: false,
      permission: { mode: 'allow' },
    })
  ).json();
  assert.match(created.acpSessionId, /^sess-/);

  const listActive = await (await adapter.post('/invocations', { action: 'list' })).json();
  assert.ok(Array.isArray(listActive.sessions));
  assert.equal(listActive.sessions.length, 0, 'active sessions are not resumable listings');

  const closed = await (
    await adapter.post('/invocations', { action: 'close', sessionId: 'mgmt-session' })
  ).json();
  assert.equal(closed.closed, true);

  const listAfter = await (await adapter.post('/invocations', { action: 'list' })).json();
  assert.ok(listAfter.sessions.some((session) => session.sessionId === created.acpSessionId));
});

test('runtime: ping reports HealthyBusy and cancel ends the stream', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const healthy = await (await fetch(`http://127.0.0.1:${adapter.port}/ping`)).json();
  assert.equal(healthy.status, 'Healthy');

  const response = await adapter.post('/invocations', {
    prompt: 'hang around',
    sessionId: 'cancel-me',
    permission: { mode: 'allow' },
  });
  const eventsPromise = collectEvents(response);

  await new Promise((resolve) => setTimeout(resolve, 150));
  const busy = await (await fetch(`http://127.0.0.1:${adapter.port}/ping`)).json();
  assert.equal(busy.status, 'HealthyBusy');

  const cancelled = await (
    await adapter.post('/invocations', { action: 'cancel', sessionId: 'cancel-me' })
  ).json();
  assert.equal(cancelled.cancelled, true);

  const events = await eventsPromise;
  assert.equal(ofType(events, 'run_finished')[0].stopReason, 'cancelled');
  assert.equal(ofType(events, 'error').length, 0);
});

test('runtime: concurrent first requests for one session are serialized', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const [first, second] = await Promise.all([
    adapter.post('/invocations', {
      prompt: 'one slow',
      sessionId: 'serial-session',
      permission: { mode: 'allow' },
    }),
    adapter.post('/invocations', {
      prompt: 'two slow',
      sessionId: 'serial-session',
      permission: { mode: 'allow' },
    }),
  ]);
  const [eventsA, eventsB] = await Promise.all([collectEvents(first), collectEvents(second)]);

  for (const events of [eventsA, eventsB]) {
    assert.equal(ofType(events, 'run_finished')[0].stopReason, 'end_turn');
    assert.equal(ofType(events, 'error').length, 0);
    const outputs = ofType(events, 'text_delta')
      .filter((event) => event.channel === 'message')
      .map((event) => event.delta)
      .join('');
    assert.match(outputs, /^echo:(one slow|two slow)$/);
  }
  const readies = [...eventsA, ...eventsB].filter((event) => event.type === 'session_ready');
  assert.equal(readies.length, 2);
  assert.equal(readies[0].acpSessionId, readies[1].acpSessionId);
  assert.deepEqual(
    readies.map((ready) => ready.reused).sort(),
    [false, true],
  );
});

test('runtime: falls back to committed chunks without the token plugin', async (t) => {
  const adapter = await startAdapter({ acpEnv: { FAKE_ACP_TOKENS: '0' } });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'hello fallback',
      sessionId: 'no-token-session',
      permission: { mode: 'allow' },
    }),
  );

  const messageDeltas = ofType(events, 'text_delta').filter((event) => event.channel === 'message');
  assert.equal(messageDeltas.map((event) => event.delta).join(''), 'echo:hello fallback');
  assert.ok(messageDeltas.every((event) => event.token !== true));
  assert.equal(ofType(events, 'text_correction').length, 0);
  assert.equal(ofType(events, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: appends the missing committed suffix after tokens', async (t) => {
  const adapter = await startAdapter({ acpEnv: { FAKE_ACP_COMMIT_SUFFIX: ' [durable]' } });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'hello suffix',
      sessionId: 'suffix-session',
      permission: { mode: 'allow' },
    }),
  );

  const messageDeltas = ofType(events, 'text_delta').filter((event) => event.channel === 'message');
  assert.equal(messageDeltas.map((event) => event.delta).join(''), 'echo:hello suffix [durable]');
  const correction = messageDeltas.find((event) => event.correction === true);
  assert.ok(correction, 'the missing suffix should be emitted as a correction delta');
  assert.equal(correction.delta, ' [durable]');
  assert.equal(ofType(events, 'text_correction').length, 0);
});

test('runtime: replaces tokens when the committed text diverges', async (t) => {
  const adapter = await startAdapter({ acpEnv: { FAKE_ACP_COMMIT_OVERRIDE: 'CANONICAL' } });
  t.after(() => adapter.close());

  const body = await (
    await adapter.post('/invocations', {
      prompt: 'hello divergence',
      sessionId: 'divergence-session',
      stream: false,
      includeEvents: true,
      permission: { mode: 'allow' },
    })
  ).json();

  assert.equal(body.output, 'CANONICAL');
  const correction = body.events.find((event) => event.type === 'text_correction');
  assert.ok(correction, 'divergent committed text should be reported as a correction');
  assert.equal(correction.text, 'CANONICAL');
  assert.equal(correction.reason, 'token_commit_mismatch');
});

test('runtime: mounts an AgentArts gateway MCP target into the ACP session', async (t) => {
  const adapter = await startAdapter({
    gateway: {
      mcpUrl: 'https://gateway.example.com/mcp?token=hidden',
      serverName: 'agentarts-gw',
      apiKey: 'api-secret',
      headers: { 'x-tenant': 't1' },
    },
  });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'use gateway tools',
      sessionId: 'gateway-session',
      permission: { mode: 'allow' },
    }),
  );

  const ready = ofType(events, 'session_ready')[0];
  assert.equal(ready.mcpServers.length, 1);
  assert.equal(ready.mcpServers[0].name, 'agentarts-gw');
  assert.equal(ready.mcpServers[0].type, 'http');
  assert.equal(ready.mcpServers[0].url, 'https://gateway.example.com/mcp');
  assert.deepEqual(ready.mcpServers[0].headerNames.sort(), ['x-api-key', 'x-tenant']);
  assert.equal(ready.gateway.source, 'direct');
  assert.equal(ready.gateway.endpoint, 'https://gateway.example.com/mcp');
  assert.equal(JSON.stringify(ready).includes('api-secret'), false);
  assert.equal(JSON.stringify(ready).includes('hidden'), false);
  assert.equal(ofType(events, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: per-request gateway override is normalized', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'request gateway',
      sessionId: 'request-gateway-session',
      gateway: { mcpUrl: 'https://request.example.com/mcp', serverName: 'request-gw' },
      permission: { mode: 'allow' },
    }),
  );
  const ready = ofType(events, 'session_ready')[0];
  assert.equal(ready.mcpServers[0].name, 'request-gw');
  assert.equal(ready.mcpServers[0].url, 'https://request.example.com/mcp');
  assert.equal(ready.gateway.source, 'direct');
});

test('runtime: gateway resolution failures are reported as JSON errors', async (t) => {
  const adapter = await startAdapter({
    gatewayResolver: {
      async resolve() {
        throw new AdapterError('gateway down', {
          code: 'gateway_target_unavailable',
          statusCode: 502,
        });
      },
    },
  });
  t.after(() => adapter.close());

  const response = await adapter.post('/invocations', {
    prompt: 'broken gateway',
    gateway: { mcpUrl: 'https://broken.example.com/mcp' },
    permission: { mode: 'allow' },
  });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, 'gateway_target_unavailable');
  assert.match(body.error.message, /gateway down/);
});

test('runtime: rejects unsupported SSE MCP servers', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const response = await adapter.post('/invocations', {
    prompt: 'sse server',
    mcpServers: [{ name: 'sse', type: 'sse', url: 'https://sse.example.com/mcp' }],
    permission: { mode: 'allow' },
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, 'mcp_sse_unsupported');
});

test('runtime: gateway MCP list is fixed after session creation', async (t) => {
  const adapter = await startAdapter({
    gateway: { mcpUrl: 'https://first.example.com/mcp', serverName: 'agentarts-gw' },
  });
  t.after(() => adapter.close());

  const headers = { 'x-hw-agentarts-session-id': 'gateway-fixed-session' };
  const first = await collectEvents(
    await adapter.post('/invocations', { prompt: 'first', permission: { mode: 'allow' } }, headers),
  );
  const firstReady = ofType(first, 'session_ready')[0];
  assert.equal(firstReady.gateway.applied, true);
  assert.equal(firstReady.mcpServers[0].url, 'https://first.example.com/mcp');

  const second = await collectEvents(
    await adapter.post(
      '/invocations',
      {
        prompt: 'second',
        gateway: { mcpUrl: 'https://second.example.com/mcp', serverName: 'agentarts-gw' },
        permission: { mode: 'allow' },
      },
      headers,
    ),
  );
  const secondReady = ofType(second, 'session_ready')[0];
  assert.equal(secondReady.reused, true);
  assert.equal(secondReady.gateway.applied, false);
  assert.equal(secondReady.mcpServers[0].url, 'https://first.example.com/mcp');
  assert.equal(ofType(second, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: explicit SSE transport mounts the stdio bridge', async (t) => {
  const adapter = await startAdapter({
    gateway: {
      mcpUrl: 'https://sse-gateway.example.com/sse',
      transport: 'sse',
      serverName: 'agentarts-gw',
    },
  });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'explicit sse bridge',
      sessionId: 'bridge-explicit-session',
      permission: { mode: 'allow' },
    }),
  );

  const ready = ofType(events, 'session_ready')[0];
  assert.ok(ready, 'session should be created through the stdio bridge');
  assert.equal(ready.gateway.transport, 'sse-bridge');
  assert.equal(ready.gateway.applied, true);
  assert.equal(ready.mcpServers[0].type, 'stdio');
  assert.equal(ready.mcpServers[0].command, process.execPath);
  assert.equal(ofType(events, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: gateway mount failures include redacted gateway context', async (t) => {
  const adapter = await startAdapter({
    acpEnv: { FAKE_ACP_FAIL_HTTP_MCP: '1' },
    gateway: { mcpUrl: 'https://gateway.example.com/mcp', serverName: 'agentarts-gw' },
  });
  t.after(() => adapter.close());

  const response = await adapter.post('/invocations', {
    prompt: 'mount fails',
    sessionId: 'gateway-mount-failure',
    permission: { mode: 'allow' },
  });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, 'gateway_mcp_mount_failed');
  assert.equal(body.error.data.gateway.transport, 'http');
  assert.equal(body.error.data.retriedAfterHttpFailure, false);
  assert.equal(body.error.data.bridgeLog.length, 0);
  assert.match(JSON.stringify(body.error.data.acpData), /mcp-client/);
});

test('runtime: forwards invocation workload credentials to the gateway', async (t) => {
  const adapter = await startAdapter({
    gateway: { mcpUrl: 'https://gateway.example.com/mcp', serverName: 'agentarts-gw' },
  });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post(
      '/invocations',
      { prompt: 'auth propagation', sessionId: 'gateway-auth-session', permission: { mode: 'allow' } },
      {
        'X-HW-AgentGateway-Workload-Access-Token': 'runtime-secret-token',
        'X-HW-AgentGateway-User-Id': 'user-42',
      },
    ),
  );
  const ready = ofType(events, 'session_ready')[0];
  assert.ok(ready.gateway.headerNames.includes('X-HW-AgentGateway-Workload-Access-Token'));
  assert.ok(ready.gateway.headerNames.includes('X-HW-AgentGateway-User-Id'));
  assert.equal(JSON.stringify(ready).includes('runtime-secret-token'), false);
  assert.equal(ofType(events, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: injects the system prompt through the DSH system-prompt section', async (t) => {
  const adapter = await startAdapter({ systemPrompt: 'Always answer with one sentence.' });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'system prompt',
      sessionId: 'system-prompt-session',
      permission: { mode: 'allow' },
    }),
  );
  const ready = ofType(events, 'session_ready')[0];
  assert.ok(ready.systemPrompt, 'systemPrompt metadata should be present');
  assert.equal(ready.systemPrompt.applied, true);
  assert.equal(ready.systemPrompt.mode, 'append');
  assert.ok(ready.systemPrompt.bytes > 0);
  assert.equal(
    ready.mcpServers.some((server) => server.name === 'dsh-system-prompt'),
    false,
  );
  assert.equal(
    JSON.stringify(ready).includes('Always answer with one sentence.'),
    false,
  );
});

test('runtime: per-request system prompt overrides the instance default', async (t) => {
  const adapter = await startAdapter({ systemPrompt: 'instance prompt' });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'override system prompt',
      sessionId: 'system-prompt-override',
      systemPrompt: 'request prompt',
      permission: { mode: 'allow' },
    }),
  );
  const ready = ofType(events, 'session_ready')[0];
  assert.equal(ready.systemPrompt.bytes, Buffer.byteLength('request prompt', 'utf8'));
  assert.equal(ready.systemPrompt.applied, true);
  assert.equal(ready.systemPrompt.mode, 'append');
});

test('runtime: replace and replace-all system prompt modes', async (t) => {
  const adapter = await startAdapter({ systemPrompt: 'default prompt' });
  t.after(() => adapter.close());

  for (const mode of ['replace', 'replace-all']) {
    const events = await collectEvents(
      await adapter.post('/invocations', {
        prompt: `mode ${mode}`,
        sessionId: `system-prompt-mode-${mode}`,
        systemPrompt: `${mode} prompt`,
        systemPromptMode: mode,
        permission: { mode: 'allow' },
      }),
    );
    const ready = ofType(events, 'session_ready')[0];
    assert.equal(ready.systemPrompt.mode, mode);
    assert.equal(ready.systemPrompt.bytes, Buffer.byteLength(`${mode} prompt`));
  }
});

test('runtime: system prompt can be replaced on a reused session', async (t) => {
  const adapter = await startAdapter({ systemPrompt: 'first prompt' });
  t.after(() => adapter.close());

  const headers = { 'x-hw-agentarts-session-id': 'system-prompt-reuse' };
  const first = await collectEvents(
    await adapter.post('/invocations', { prompt: 'first', permission: { mode: 'allow' } }, headers),
  );
  assert.equal(ofType(first, 'session_ready')[0].systemPrompt.bytes, Buffer.byteLength('first prompt'));

  const second = await collectEvents(
    await adapter.post(
      '/invocations',
      { prompt: 'second', systemPrompt: 'second prompt', permission: { mode: 'allow' } },
      headers,
    ),
  );
  const ready = ofType(second, 'session_ready')[0];
  assert.equal(ready.reused, true);
  assert.equal(ready.systemPrompt.bytes, Buffer.byteLength('second prompt'));
  assert.equal(ready.systemPrompt.applied, true);
  assert.equal(ready.systemPrompt.mode, 'append');
});

test('runtime: rejects an invalid system prompt mode', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const response = await adapter.post('/invocations', {
    prompt: 'bad mode',
    systemPrompt: 'prompt',
    systemPromptMode: 'sideways',
    permission: { mode: 'allow' },
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, 'invalid_system_prompt_mode');
});

test('runtime: oversized system prompt is rejected with 400', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const response = await adapter.post('/invocations', {
    prompt: 'too long',
    systemPrompt: 'x'.repeat(300_000),
    permission: { mode: 'allow' },
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, 'system_prompt_too_large');
});

test('runtime: close then resume the persisted ACP session', async (t) => {
  const adapter = await startAdapter();
  t.after(() => adapter.close());

  const created = await (
    await adapter.post('/invocations', {
      prompt: 'remember this',
      sessionId: 'resume-session',
      stream: false,
      permission: { mode: 'allow' },
    })
  ).json();
  assert.match(created.acpSessionId, /^sess-/);

  const closed = await (
    await adapter.post('/invocations', { action: 'close', sessionId: 'resume-session' })
  ).json();
  assert.equal(closed.closed, true);

  const resumed = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'what did I say?',
      sessionId: 'resume-session',
      acpSessionId: created.acpSessionId,
      permission: { mode: 'allow' },
    }),
  );
  const ready = ofType(resumed, 'session_ready')[0];
  assert.equal(ready.acpSessionId, created.acpSessionId);
  assert.equal(ready.resumed, true);
  assert.equal(ready.reused, false);
  assert.equal(ofType(resumed, 'run_finished')[0].stopReason, 'end_turn');
});

test('runtime: prompt timeout aborts the turn and reports an error', async (t) => {
  const adapter = await startAdapter({ promptTimeoutMs: 400 });
  t.after(() => adapter.close());

  const events = await collectEvents(
    await adapter.post('/invocations', {
      prompt: 'hang tight',
      sessionId: 'timeout-me',
      permission: { mode: 'allow' },
    }),
  );

  const error = ofType(events, 'error')[0];
  assert.ok(error, 'timeout should emit an error event');
  assert.equal(error.code, 'prompt_timeout');
  const finished = ofType(events, 'run_finished')[0];
  assert.equal(finished.stopReason, 'cancelled');
  assert.equal(finished.error.code, 'prompt_timeout');
});
