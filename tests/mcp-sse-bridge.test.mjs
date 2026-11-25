import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';

import { SSE_BRIDGE_PATH } from '../src/gateway-mcp.js';

/**
 * Start a minimal legacy SSE MCP server.
 *
 * @param {{ headerToCheck?: string }} [options]
 */
async function startSseMcpServer(options = {}) {
  /** @type {import('node:http').ServerResponse | null} */
  let stream = null;
  /** @type {any[]} */
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      if (options.headerToCheck !== undefined) {
        assert.equal(req.headers[options.headerToCheck], 'secret');
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('event: endpoint\ndata: /messages\n\n');
      stream = res;
      return;
    }
    if (req.method === 'POST' && req.url === '/messages') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
      }
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      requests.push(message);
      res.writeHead(202).end();
      if (message.id === undefined || stream === null) {
        return;
      }
      /** @type {any} */
      let result;
      if (message.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'sse-mock', version: '1.0.0' },
        };
      } else if (message.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'echo',
              description: 'Echo text',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            },
          ],
        };
      } else if (message.method === 'tools/call') {
        result = {
          content: [{ type: 'text', text: `ECHO:${message.params?.arguments?.text ?? ''}` }],
          isError: false,
        };
      } else {
        stream.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `Method not found: ${message.method}` },
          })}\n\n`,
        );
        return;
      }
      stream.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`,
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/sse`,
    requests,
    close: () =>
      new Promise((resolve) => {
        try {
          stream?.end();
        } catch {
          // Ignore.
        }
        server.close(() => resolve(undefined));
      }),
  };
}

test('mcp-sse-bridge: relays stdio JSON-RPC to a legacy SSE server', async (t) => {
  const upstream = await startSseMcpServer({ headerToCheck: 'x-api-key' });
  const child = spawn(process.execPath, [SSE_BRIDGE_PATH, upstream.url], {
    env: { ...process.env, MCP_BRIDGE_HEADERS: JSON.stringify({ 'x-api-key': 'secret' }) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  /** @type {string[]} */
  const stderr = [];
  /** @type {Map<number, (message: any) => void>} */
  const waiters = new Map();
  const messages = createInterface({ input: child.stdout });
  messages.on('line', (line) => {
    const text = line.trim();
    if (text === '') {
      return;
    }
    const message = JSON.parse(text);
    const waiter = waiters.get(message.id);
    if (waiter !== undefined) {
      waiters.delete(message.id);
      waiter(message);
    }
  });
  createInterface({ input: child.stderr }).on('line', (line) => stderr.push(line));
  t.after(async () => {
    child.kill();
    await upstream.close();
  });

  const request = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}: ${stderr.join(' | ')}`)), 5_000);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const initialized = await request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'bridge-test', version: '1.0.0' },
  });
  assert.equal(initialized.result.serverInfo.name, 'sse-mock');

  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
  );

  const tools = await request(2, 'tools/list', {});
  assert.equal(tools.result.tools[0].name, 'echo');

  const called = await request(3, 'tools/call', { name: 'echo', arguments: { text: 'hello' } });
  assert.equal(called.result.content[0].text, 'ECHO:hello');

  assert.ok(
    upstream.requests.some((entry) => entry.method === 'initialize'),
    'upstream should receive initialize',
  );
});
