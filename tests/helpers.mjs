/**
 * Shared test utilities: temporary directories, an approval callback server,
 * SSE parsing and a fully wired adapter on an ephemeral port.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAgentArtsServer } from '../src/server.js';
import { createLogger } from '../src/logger.js';

// Keep the AgentArts runtime's console logger quiet unless a test opts in.
process.env.AGENTARTS_LOG_LEVEL ??= 'ERROR';

export const fakeAgentPath = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
export const silentLogger = createLogger({ level: 'silent' });

/** @returns {Promise<string>} */
export async function makeTempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'dsh-acp-agentarts-'));
}

/** @param {string} dir */
export async function removeTempDir(dir) {
  await rm(dir, { recursive: true, force: true });
}

/**
 * @param {import('node:http').Server} server
 * @returns {Promise<void>}
 */
export function waitForListening(server) {
  return new Promise((resolve, reject) => {
    if (server.listening) {
      resolve();
      return;
    }
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
}

/**
 * Start an HTTP endpoint that plays the role of the user's approval service.
 *
 * @param {(request: any, index: number) => any | Promise<any>} handler
 * @returns {Promise<{ url: string, requests: any[], close: () => Promise<void> }>}
 */
export async function startApprovalServer(handler) {
  /** @type {any[]} */
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = { raw: body };
    }
    requests.push(parsed);
    try {
      const answer = await handler(parsed, requests.length);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? { decision: 'allow' }));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(error?.message ?? error));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/approve`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Parse `text/event-stream` frames produced by the AgentArts runtime.
 *
 * @param {Response} response
 * @returns {AsyncGenerator<any, void, unknown>}
 */
export async function* readSse(response) {
  const body = response.body;
  if (body === null) {
    return;
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (data !== '') {
        yield JSON.parse(data);
      }
      index = buffer.indexOf('\n\n');
    }
  }
}

/**
 * @param {Response} response
 * @returns {Promise<any[]>}
 */
export async function collectEvents(response) {
  /** @type {any[]} */
  const events = [];
  for await (const event of readSse(response)) {
    events.push(event);
  }
  return events;
}

/**
 * Start the adapter against the fake ACP agent on an ephemeral port.
 *
 * @param {Record<string, any>} [options]
 */
export async function startAdapter(options = {}) {
  const cwd = options.defaultCwd ?? (await makeTempDir());
  const ownsDir = options.defaultCwd === undefined;
  const serverBundle = createAgentArtsServer({
    acpCommand: process.execPath,
    acpArgs: [fakeAgentPath],
    defaultCwd: cwd,
    logger: silentLogger,
    permissionMode: 'callback',
    approvalTimeoutMs: 5_000,
    promptTimeoutMs: 20_000,
    sessionTtlMs: 60_000,
    ...options,
  });
  const server = serverBundle.app.run('127.0.0.1', 0);
  await waitForListening(server);
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    ...serverBundle,
    server,
    port,
    cwd,
    /**
     * @param {string} route
     * @param {any} body
     * @param {Record<string, string>} [headers]
     */
    async post(route, body, headers = {}) {
      return fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await serverBundle.agent.dispose();
      if (ownsDir) {
        await removeTempDir(cwd);
      }
    },
  };
}
