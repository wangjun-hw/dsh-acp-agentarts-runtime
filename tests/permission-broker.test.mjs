import assert from 'node:assert/strict';
import test from 'node:test';

import { PermissionBroker, normalizePermissionConfig } from '../src/permission-broker.js';
import { normalizePermissionDecision } from '../src/protocol.js';
import { silentLogger, startApprovalServer } from './helpers.mjs';

const OPTIONS = [
  { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' },
];

/** @param {any} input */
function request(input = {}) {
  return { sessionId: 'sess-1', toolCall: { toolCallId: 'call-1', title: 'Write file' }, options: OPTIONS, ...input };
}

/**
 * @param {Partial<import('../src/permission-broker.js').PermissionConfig>} [defaults]
 * @param {any} [fetchImpl]
 */
function broker(defaults = {}, fetchImpl) {
  return new PermissionBroker({
    defaults: { mode: 'callback', timeoutMs: 2_000, ...defaults },
    fetchImpl,
    logger: silentLogger,
  });
}

test('permission decisions: keyword and ACP outcome normalization', () => {
  assert.equal(normalizePermissionDecision('allow', OPTIONS)?.optionId, 'allow-1');
  assert.equal(normalizePermissionDecision('allow_always', OPTIONS)?.optionId, 'allow-always');
  assert.equal(normalizePermissionDecision('reject', OPTIONS)?.optionId, 'reject-1');
  assert.equal(normalizePermissionDecision('cancel', OPTIONS)?.optionId, null);
  assert.equal(normalizePermissionDecision({ decision: 'reject_once' }, OPTIONS)?.optionId, 'reject-1');
  assert.equal(normalizePermissionDecision({ optionId: 'allow-always' }, OPTIONS)?.decision, 'allow');
  assert.equal(
    normalizePermissionDecision({ outcome: { outcome: 'selected', optionId: 'reject-always' } }, OPTIONS)
      ?.decision,
    'reject',
  );
  assert.equal(normalizePermissionDecision({ outcome: { outcome: 'cancelled' } }, OPTIONS)?.decision, 'cancel');
  assert.equal(normalizePermissionDecision(true, OPTIONS)?.decision, 'allow');
  assert.equal(normalizePermissionDecision('maybe', OPTIONS), null);
  assert.equal(normalizePermissionDecision({ optionId: 'unknown' }, OPTIONS), null);
});

test('permission config: rejects invalid enums', () => {
  assert.throws(() => normalizePermissionConfig({ mode: 'maybe' }), /不支持的权限模式/);
  assert.throws(() => normalizePermissionConfig({ mode: 'callback', fallback: 'nope' }), /fallback/);
  const config = normalizePermissionConfig(
    { mode: 'callback', callbackUrl: 'http://127.0.0.1:1/approve', timeoutMs: 10 },
    { headers: { 'x-from-default': '1' } },
  );
  assert.equal(config.mode, 'callback');
  assert.equal(config.timeoutMs, 10);
  assert.equal(config.headers['x-from-default'], '1');
});

test('permission broker: policy modes answer without a callback', async () => {
  const allow = await broker({ mode: 'allow' }).decide({
    requestId: 'p1',
    request: request(),
    sessionKey: 'sess-1',
    acpSessionId: 'sess-1',
  });
  assert.equal(allow.decision, 'allow');
  assert.equal(allow.optionId, 'allow-1');
  assert.equal(allow.source, 'policy');

  const reject = await broker({ mode: 'reject' }).decide({
    requestId: 'p2',
    request: request(),
    sessionKey: 'sess-1',
    acpSessionId: 'sess-1',
  });
  assert.equal(reject.decision, 'reject');
  assert.equal(reject.optionId, 'reject-1');

  const cancel = await broker({ mode: 'cancel' }).decide({
    requestId: 'p3',
    request: request(),
    sessionKey: 'sess-1',
    acpSessionId: 'sess-1',
  });
  assert.deepEqual(cancel.response, { outcome: { outcome: 'cancelled' } });
});

test('permission broker: callback answer drives the ACP outcome', async () => {
  const approval = await startApprovalServer(() => ({ decision: 'reject_once' }));
  try {
    const decision = await broker({ callbackUrl: approval.url }).decide({
      requestId: 'perm-abc',
      request: request(),
      sessionKey: 'sess-42',
      acpSessionId: 'sess-acp-42',
    });
    assert.equal(decision.decision, 'reject');
    assert.equal(decision.optionId, 'reject-1');
    assert.equal(decision.source, 'callback');
    assert.deepEqual(decision.response, { outcome: { outcome: 'selected', optionId: 'reject-1' } });

    assert.equal(approval.requests.length, 1);
    const body = approval.requests[0];
    assert.equal(body.type, 'dsh-acp/permission_request');
    assert.equal(body.requestId, 'perm-abc');
    assert.equal(body.sessionId, 'sess-42');
    assert.equal(body.acpSessionId, 'sess-acp-42');
    assert.equal(body.toolCall.toolCallId, 'call-1');
    assert.equal(body.options.length, 4);
    assert.ok(body.expiresAt);
  } finally {
    await approval.close();
  }
});

test('permission broker: optionId answer is honored', async () => {
  const approval = await startApprovalServer(() => ({ optionId: 'allow-always' }));
  try {
    const decision = await broker({ callbackUrl: approval.url }).decide({
      requestId: 'perm-1',
      request: request(),
      sessionKey: 'sess-1',
      acpSessionId: 'sess-1',
    });
    assert.equal(decision.decision, 'allow');
    assert.equal(decision.optionId, 'allow-always');
  } finally {
    await approval.close();
  }
});

test('permission broker: HTTP failures fall back', async () => {
  const approval = await startApprovalServer(() => {
    throw new Error('approval service down');
  });
  try {
    const decision = await broker({ callbackUrl: approval.url, fallback: 'reject' }).decide({
      requestId: 'perm-2',
      request: request(),
      sessionKey: 'sess-1',
      acpSessionId: 'sess-1',
    });
    assert.equal(decision.decision, 'reject');
    assert.equal(decision.source, 'fallback');
    assert.equal(decision.error.code, 'permission_callback_http_error');
  } finally {
    await approval.close();
  }
});

test('permission broker: timeout falls back to cancel', async () => {
  const approval = await startApprovalServer(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { decision: 'allow' };
  });
  try {
    const decision = await broker({ callbackUrl: approval.url, timeoutMs: 60 }).decide({
      requestId: 'perm-3',
      request: request(),
      sessionKey: 'sess-1',
      acpSessionId: 'sess-1',
    });
    assert.equal(decision.decision, 'cancel');
    assert.equal(decision.error.code, 'permission_callback_timeout');
    assert.equal(decision.source, 'fallback');
  } finally {
    await approval.close();
  }
});

test('permission broker: abort cancels without waiting for the callback', async () => {
  const approval = await startApprovalServer(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { decision: 'allow' };
  });
  try {
    const controller = new AbortController();
    const pending = broker({ callbackUrl: approval.url, timeoutMs: 5_000 }).decide({
      requestId: 'perm-4',
      request: request(),
      sessionKey: 'sess-1',
      acpSessionId: 'sess-1',
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 40);
    const decision = await pending;
    assert.equal(decision.decision, 'cancel');
    assert.equal(decision.source, 'aborted');
  } finally {
    await approval.close();
  }
});

test('permission broker: in-process hook and missing callback fallback', async () => {
  const hookDecision = await broker({
    onRequest: async (payload) => {
      assert.equal(payload.requestId, 'perm-5');
      assert.equal(payload.options.length, 4);
      return { decision: 'allow_once' };
    },
  }).decide({
    requestId: 'perm-5',
    request: request(),
    sessionKey: 'sess-1',
    acpSessionId: 'sess-1',
  });
  assert.equal(hookDecision.decision, 'allow');
  assert.equal(hookDecision.source, 'hook');

  const missing = await broker({ callbackUrl: null }).decide({
    requestId: 'perm-6',
    request: request(),
    sessionKey: 'sess-1',
    acpSessionId: 'sess-1',
  });
  assert.equal(missing.decision, 'cancel');
  assert.equal(missing.source, 'fallback');
  assert.equal(missing.error.code, 'permission_callback_not_configured');
});
