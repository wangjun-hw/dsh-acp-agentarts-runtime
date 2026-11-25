import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GatewayMcpResolver,
  SSE_BRIDGE_PATH,
  describeMcpServers,
  extractGatewayTarget,
  mergeMcpServers,
  normalizeGatewayConfig,
  normalizeMcpServers,
} from '../src/gateway-mcp.js';
import { AdapterError, InputError } from '../src/protocol.js';

test('gateway mcp: normalizes ACP MCP server shapes', () => {
  const servers = normalizeMcpServers([
    {
      name: 'gateway',
      url: 'https://gateway.example.com/mcp?x=1',
      headers: { 'x-api-key': 'k', 'x-tenant': 't1' },
    },
    {
      name: 'local',
      type: 'stdio',
      command: process.execPath,
      env: { FOO: 'bar' },
    },
  ]);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0], {
    name: 'gateway',
    type: 'http',
    url: 'https://gateway.example.com/mcp?x=1',
    headers: [
      { name: 'x-api-key', value: 'k' },
      { name: 'x-tenant', value: 't1' },
    ],
  });
  assert.equal(servers[1].type, undefined);
  assert.equal(servers[1].command, process.execPath);
  assert.deepEqual(servers[1].args, []);
  assert.deepEqual(servers[1].env, [{ name: 'FOO', value: 'bar' }]);
});

test('gateway mcp: rejects unsupported or invalid servers', () => {
  assert.throws(
    () => normalizeMcpServers([{ name: 'sse', type: 'sse', url: 'https://x.example/mcp' }]),
    (error) => error instanceof InputError && error.code === 'mcp_sse_unsupported',
  );
  assert.throws(
    () => normalizeMcpServers([{ name: 'rel', command: 'relative-command' }]),
    /绝对路径/,
  );
  assert.throws(
    () =>
      normalizeMcpServers([
        { name: 'dup', url: 'https://a.example/mcp' },
        { name: 'DUP', url: 'https://b.example/mcp' },
      ]),
    /重复 name/,
  );
  assert.throws(
    () =>
      normalizeMcpServers([
        { name: 'bad', url: 'https://x.example/mcp', headers: { 'bad header': 'x' } },
      ]),
    /非法头名/,
  );
});

test('gateway mcp: merges gateway server over same-named request servers', () => {
  const base = [{ name: 'gw', type: 'http', url: 'https://old/mcp', headers: [] }];
  const extra = [{ name: 'GW', type: 'http', url: 'https://new/mcp', headers: [] }];
  const merged = mergeMcpServers(base, extra);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].url, 'https://new/mcp');
});

test('gateway mcp: normalizes gateway config and auth headers', () => {
  const config = normalizeGatewayConfig({
    mcpUrl: 'https://gateway.example.com/mcp?token=secret',
    serverName: 'agentarts-gw',
    headers: { 'x-tenant': 't1' },
    apiKey: 'api-secret',
    bearerToken: 'bearer-secret',
  });
  assert.equal(config.enabled, true);
  assert.equal(config.serverName, 'agentarts-gw');
  assert.deepEqual(config.headers, [{ name: 'x-tenant', value: 't1' }]);
  assert.equal(config.apiKey, 'api-secret');
  assert.equal(config.transport, 'auto');
  assert.equal(normalizeGatewayConfig({}).enabled, false);
  assert.throws(
    () => normalizeGatewayConfig({ mcpUrl: 'https://x.example/mcp', transport: 'grpc' }),
    /不支持的 gateway.transport/,
  );
});

test('gateway mcp: extracts target endpoint from control-plane payloads', () => {
  const target = {
    target_id: 't-1',
    name: 'tools',
    target_configuration: {
      mcp_server: {
        endpoint: 'https://mcp.example.com/mcp',
        server_type: 'streamable_http',
        headers: { 'x-target': '1' },
      },
    },
  };
  const extracted = extractGatewayTarget(target);
  assert.equal(extracted.endpoint, 'https://mcp.example.com/mcp');
  assert.equal(extracted.serverType, 'streamable_http');
  assert.equal(extracted.name, 'tools');

  const description = describeMcpServers([
    {
      name: 'gw',
      type: 'http',
      url: 'https://user:pass@gateway.example.com/mcp?token=secret',
      headers: [{ name: 'x-api-key', value: 'secret' }],
    },
  ]);
  assert.equal(description[0].url, 'https://gateway.example.com/mcp');
  assert.deepEqual(description[0].headerNames, ['x-api-key']);
  assert.equal(JSON.stringify(description).includes('secret'), false);
});

test('gateway mcp: direct URL resolver injects API key and bearer headers', async () => {
  const resolver = new GatewayMcpResolver(
    {
      mcpUrl: 'https://gateway.example.com/mcp?token=secret',
      serverName: 'agentarts-gw',
      headers: { 'x-tenant': 't1' },
      apiKey: 'api-secret',
      bearerToken: 'bearer-secret',
    },
    { clientFactory: () => assert.fail('control plane must not be used for a direct URL') },
  );
  const resolved = await resolver.resolve();
  assert.equal(resolved.server.name, 'agentarts-gw');
  assert.equal(resolved.server.type, 'http');
  assert.deepEqual(
    resolved.server.headers.map((entry) => entry.name),
    ['x-tenant', 'x-api-key', 'authorization'],
  );
  assert.equal(resolved.meta.source, 'direct');
  assert.equal(resolved.meta.endpoint, 'https://gateway.example.com/mcp');
  assert.equal(JSON.stringify(resolved.meta).includes('secret'), false);
});

test('gateway mcp: control-plane resolver supports target id, name and caching', async () => {
  let calls = 0;
  const target = {
    target_id: 't-1',
    name: 'tools',
    target_configuration: {
      mcp_server: {
        endpoint: 'https://target.example.com/mcp',
        server_type: 'streamable_http',
        headers: { 'x-target': '1' },
      },
    },
  };
  let now = 0;
  const resolver = new GatewayMcpResolver(
    { gatewayId: 'g-1', targetId: 't-1', cacheTtlMs: 1000 },
    {
      now: () => now,
      clientFactory: () => ({
        async getGatewayTarget(gatewayId, targetId) {
          calls += 1;
          assert.equal(gatewayId, 'g-1');
          assert.equal(targetId, 't-1');
          return { success: true, statusCode: 200, data: { target } };
        },
        async listGatewayTargets() {
          calls += 1;
          return { success: true, statusCode: 200, data: { targets: [target] } };
        },
      }),
    },
  );

  const first = await resolver.resolve();
  assert.equal(first.server.url, 'https://target.example.com/mcp');
  assert.equal(first.meta.source, 'control-plane');
  assert.equal(first.meta.targetId, 't-1');
  assert.equal(first.meta.targetName, 'tools');
  assert.deepEqual(first.server.headers, [{ name: 'x-target', value: '1' }]);

  const cached = await resolver.resolve();
  assert.equal(cached, first);
  assert.equal(calls, 1);

  now = 1001;
  await resolver.resolve();
  assert.equal(calls, 2);

  const byName = new GatewayMcpResolver(
    { gatewayId: 'g-1', targetName: 'tools' },
    {
      clientFactory: () => ({
        async listGatewayTargets() {
          return { success: true, statusCode: 200, data: { targets: [target] } };
        },
      }),
    },
  );
  assert.equal((await byName.resolve()).server.url, 'https://target.example.com/mcp');
});

test('gateway mcp: target details are fetched after a list summary', async () => {
  let detailCalls = 0;
  const resolver = new GatewayMcpResolver(
    { gatewayId: 'g-1', targetName: 'tools', cacheTtlMs: 0 },
    {
      clientFactory: () => ({
        async listGatewayTargets() {
          return {
            success: true,
            statusCode: 200,
            data: { targets: [{ target_id: 't-1', name: 'tools', status: 'running' }] },
          };
        },
        async getGatewayTarget(gatewayId, targetId) {
          detailCalls += 1;
          assert.equal(gatewayId, 'g-1');
          assert.equal(targetId, 't-1');
          return {
            success: true,
            statusCode: 200,
            data: {
              target: {
                target_id: 't-1',
                name: 'tools',
                target_configuration: {
                  mcp_server: {
                    endpoint: 'https://details.example.com/mcp',
                    server_type: 'streamable_http',
                  },
                },
              },
            },
          };
        },
      }),
    },
  );
  const resolved = await resolver.resolve();
  assert.equal(detailCalls, 1);
  assert.equal(resolved.server.url, 'https://details.example.com/mcp');
  assert.equal(resolved.meta.targetId, 't-1');
});

test('gateway mcp: accepts camelCase and JSON-encoded target configuration', () => {
  const target = {
    target_id: 't-2',
    name: 'encoded',
    target_configuration: JSON.stringify({
      mcpServer: {
        endpoint: 'https://encoded.example.com/mcp',
        serverType: 'streamable_http',
        headers: { 'x-target': '1' },
      },
    }),
  };
  const extracted = extractGatewayTarget(target);
  assert.equal(extracted.endpoint, 'https://encoded.example.com/mcp');
  assert.equal(extracted.serverType, 'streamable_http');
  assert.deepEqual(extracted.headers, { 'x-target': '1' });
});

test('gateway mcp: missing endpoint reports target shape without values', async () => {
  const resolver = new GatewayMcpResolver(
    { gatewayId: 'g-1', targetName: 'empty', cacheTtlMs: 0 },
    {
      clientFactory: () => ({
        async listGatewayTargets() {
          return { success: true, data: { targets: [{ target_id: 't-3', name: 'empty' }] } };
        },
        async getGatewayTarget() {
          return {
            success: true,
            data: {
              target: {
                target_id: 't-3',
                name: 'empty',
                target_configuration: { mcp_server: { server_type: 'sse' } },
              },
            },
          };
        },
      }),
    },
  );
  await assert.rejects(
    () => resolver.resolve(),
    (error) => {
      assert.equal(error.code, 'gateway_target_endpoint_missing');
      assert.equal(error.data.shape.mcpServerKeys[0], 'server_type');
      assert.ok(error.data.shape.paths.some((path) => path.includes('mcp_server')));
      assert.equal(JSON.stringify(error.data).includes('sse'), false);
      return true;
    },
  );
});

test('gateway mcp: target-* name is used as detail id when summary has no id', async () => {
  let requestedId = null;
  const resolver = new GatewayMcpResolver(
    { gatewayId: 'g-1', targetName: 'target-ocvc9am3', cacheTtlMs: 0 },
    {
      clientFactory: () => ({
        async listGatewayTargets() {
          return { success: true, data: { targets: [{ name: 'target-ocvc9am3' }] } };
        },
        async getGatewayTarget(gatewayId, targetId) {
          requestedId = targetId;
          return {
            success: true,
            data: {
              target: {
                target_id: 'target-ocvc9am3',
                name: 'target-ocvc9am3',
                target_configuration: {
                  mcp_server: { endpoint: 'https://target.example.com/mcp' },
                },
              },
            },
          };
        },
      }),
    },
  );
  const resolved = await resolver.resolve();
  assert.equal(requestedId, 'target-ocvc9am3');
  assert.equal(resolved.server.url, 'https://target.example.com/mcp');
});

test('gateway mcp: workload token and user id headers', async () => {
  const resolver = new GatewayMcpResolver({
    mcpUrl: 'https://gateway.example.com/mcp',
    accessToken: 'workload-token',
    userId: 'user-1',
  });
  const resolved = await resolver.resolve();
  assert.deepEqual(
    resolved.server.headers.map((entry) => entry.name),
    ['X-HW-AgentGateway-Workload-Access-Token', 'X-HW-AgentGateway-User-Id'],
  );
  assert.deepEqual(resolved.meta.headerNames, [
    'X-HW-AgentGateway-Workload-Access-Token',
    'X-HW-AgentGateway-User-Id',
  ]);
  assert.equal(JSON.stringify(resolved.meta).includes('workload-token'), false);

  const customHeader = await new GatewayMcpResolver({
    mcpUrl: 'https://gateway.example.com/mcp',
    accessToken: 'iam-token',
    accessTokenHeader: 'X-Auth-Token',
  }).resolve();
  assert.deepEqual(
    customHeader.server.headers.map((entry) => entry.name),
    ['X-Auth-Token'],
  );
});

test('gateway mcp: SSE targets use the stdio bridge', async () => {
  const direct = await new GatewayMcpResolver({
    mcpUrl: 'https://gateway.example.com/sse',
    headers: { 'x-api-key': 'k' },
  }).resolve();
  assert.equal(direct.meta.transport, 'sse-bridge');
  assert.equal(direct.server.type, undefined);
  assert.equal(direct.server.command, process.execPath);
  assert.deepEqual(direct.server.args, [SSE_BRIDGE_PATH, 'https://gateway.example.com/sse']);
  assert.equal(direct.server.env[0].name, 'MCP_BRIDGE_HEADERS');
  assert.deepEqual(JSON.parse(direct.server.env[0].value), { 'x-api-key': 'k' });

  const controlPlane = await new GatewayMcpResolver(
    { gatewayId: 'g-1', targetId: 't-1', transport: 'auto' },
    {
      clientFactory: () => ({
        async getGatewayTarget() {
          return {
            success: true,
            data: {
              target: {
                target_id: 't-1',
                target_configuration: {
                  mcp_server: {
                    endpoint: 'https://sse.example.com/sse',
                    server_type: 'sse',
                  },
                },
              },
            },
          };
        },
      }),
    },
  ).resolve();
  assert.equal(controlPlane.meta.transport, 'sse-bridge');
  assert.equal(controlPlane.server.args[1], 'https://sse.example.com/sse');

  const forcedHttp = await new GatewayMcpResolver({
    mcpUrl: 'https://gateway.example.com/sse',
    transport: 'http',
  }).resolve();
  assert.equal(forcedHttp.meta.transport, 'http');
  assert.equal(forcedHttp.server.type, 'http');
});

test('gateway mcp: authorizer metadata drives header name and auth checks', async () => {
  const client = {
    async getGateway() {
      return {
        success: true,
        data: {
          gateway: {
            authorizer_type: 'api_key',
            authorizer_configuration: { header_name: 'x-custom-key' },
          },
        },
      };
    },
    async getGatewayTarget() {
      return {
        success: true,
        data: {
          target: {
            target_id: 't-1',
            target_configuration: { mcp_server: { endpoint: 'https://gw.example.com/mcp' } },
          },
        },
      };
    },
  };

  const resolved = await new GatewayMcpResolver(
    { gatewayId: 'g-1', targetId: 't-1', apiKey: 'secret-key' },
    { clientFactory: () => client },
  ).resolve();
  assert.equal(resolved.meta.authType, 'api_key');
  assert.equal(resolved.meta.authHeaderName, 'x-custom-key');
  assert.deepEqual(resolved.server.headers, [{ name: 'x-custom-key', value: 'secret-key' }]);

  await assert.rejects(
    () =>
      new GatewayMcpResolver(
        { gatewayId: 'g-1', targetId: 't-1' },
        { clientFactory: () => client },
      ).resolve(),
    (error) =>
      error instanceof AdapterError &&
      error.code === 'gateway_auth_required' &&
      error.statusCode === 401,
  );

  const defaultBearer = await new GatewayMcpResolver(
    { gatewayId: 'g-1', targetId: 't-1', apiKey: 'secret-key' },
    {
      clientFactory: () => ({
        async getGateway() {
          return { success: true, data: { gateway: { authorizer_type: 'api_key' } } };
        },
        async getGatewayTarget() {
          return {
            success: true,
            data: {
              target: {
                target_id: 't-1',
                target_configuration: { mcp_server: { endpoint: 'https://gw.example.com/mcp' } },
              },
            },
          };
        },
      }),
    },
  ).resolve();
  assert.deepEqual(defaultBearer.server.headers, [
    { name: 'Authorization', value: 'Bearer secret-key' },
  ]);
});

test('gateway mcp: uses the key exposed by the gateway authorizer config', async () => {
  const client = {
    async getGateway() {
      return {
        success: true,
        data: {
          gateway: {
            authorizer_type: 'api_key',
            authorizer_configuration: {
              api_key_configuration: { api_key: 'authorizer-secret-key' },
            },
          },
        },
      };
    },
    async getGatewayTarget() {
      return {
        success: true,
        data: {
          target: {
            target_id: 't-1',
            target_configuration: { mcp_server: { endpoint: 'https://gw.example.com/mcp' } },
          },
        },
      };
    },
  };
  const resolved = await new GatewayMcpResolver(
    { gatewayId: 'g-1', targetId: 't-1' },
    { clientFactory: () => client },
  ).resolve();
  assert.equal(resolved.meta.authKeyFromGateway, true);
  assert.deepEqual(resolved.server.headers, [
    { name: 'Authorization', value: 'Bearer authorizer-secret-key' },
  ]);
  assert.equal(JSON.stringify(resolved.meta).includes('authorizer-secret-key'), false);
});

test('gateway mcp: ambiguous and failed control-plane lookups are actionable', async () => {
  const resolver = new GatewayMcpResolver(
    { gatewayId: 'g-1', cacheTtlMs: 0 },
    {
      clientFactory: () => ({
        async listGatewayTargets() {
          return {
            success: true,
            statusCode: 200,
            data: { targets: [{ name: 'a' }, { name: 'b' }] },
          };
        },
      }),
    },
  );
  await assert.rejects(
    () => resolver.resolve(),
    (error) => error instanceof AdapterError && error.code === 'gateway_target_ambiguous',
  );

  const failed = new GatewayMcpResolver(
    { gatewayId: 'g-1', targetId: 't-1' },
    {
      clientFactory: () => ({
        async getGatewayTarget() {
          return { success: false, statusCode: 403, error: 'forbidden' };
        },
      }),
    },
  );
  await assert.rejects(
    () => failed.resolve(),
    (error) =>
      error instanceof AdapterError &&
      error.code === 'gateway_target_unavailable' &&
      error.statusCode === 502,
  );
});
