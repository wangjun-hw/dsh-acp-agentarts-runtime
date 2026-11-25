import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

import { TOKEN_STREAM_PATCH, resolveConfig } from '../src/config.js';
import { SYSTEM_PROMPT_PATCH } from '../src/system-prompt.js';

const ENV = {};

test('config: default launch mounts token and system-prompt patches', () => {
  const config = resolveConfig({ defaultCwd: process.cwd() }, ENV);
  assert.equal(config.tokenStream, true);
  assert.deepEqual(config.acp.args, [
    '--profile',
    'acp',
    '--patch',
    TOKEN_STREAM_PATCH,
    '--patch',
    SYSTEM_PROMPT_PATCH,
  ]);
  assert.equal(config.acp.env.DSH_ACP_TOKEN_STREAM, '1');
  assert.ok(existsSync(TOKEN_STREAM_PATCH), 'bundled patch must exist');
  assert.ok(existsSync(SYSTEM_PROMPT_PATCH), 'system prompt patch must exist');
});

test('config: explicit args opt out of the implicit patch', () => {
  const config = resolveConfig({ defaultCwd: process.cwd(), acpArgs: ['acp'] }, ENV);
  assert.equal(config.tokenStream, false);
  assert.deepEqual(config.acp.args, ['acp']);
  assert.equal(config.acp.env.DSH_ACP_TOKEN_STREAM, '0');
});

test('config: tokenStream=false still mounts the system-prompt patch', () => {
  const config = resolveConfig({ defaultCwd: process.cwd(), tokenStream: false }, ENV);
  assert.equal(config.tokenStream, false);
  assert.deepEqual(config.acp.args, ['--profile', 'acp', '--patch', SYSTEM_PROMPT_PATCH]);
  assert.equal(config.acp.env.DSH_ACP_TOKEN_STREAM, '0');
});

test('config: custom command without args cannot mount the patch', () => {
  const config = resolveConfig({ defaultCwd: process.cwd(), acpCommand: 'node' }, ENV);
  assert.equal(config.tokenStream, false);
  assert.deepEqual(config.acp.args, ['acp']);
});

test('config: AgentArts gateway MCP settings are read from the environment', () => {
  const config = resolveConfig(
    { defaultCwd: process.cwd() },
    {
      DSH_AGENTARTS_GATEWAY_MCP_URL: 'https://gateway.example.com/mcp',
      DSH_AGENTARTS_GATEWAY_API_KEY: 'api-secret',
      DSH_AGENTARTS_GATEWAY_TARGET_ID: 't-1',
      DSH_AGENTARTS_GATEWAY_HEADERS: '{"x-tenant":"t1"}',
      DSH_AGENTARTS_GATEWAY_CACHE_TTL_MS: '1234',
    },
  );
  assert.equal(config.gateway.mcpUrl, 'https://gateway.example.com/mcp');
  assert.equal(config.gateway.apiKey, 'api-secret');
  assert.equal(config.gateway.targetId, 't-1');
  assert.deepEqual(config.gateway.headers, { 'x-tenant': 't1' });
  assert.equal(config.gateway.cacheTtlMs, 1234);
});
