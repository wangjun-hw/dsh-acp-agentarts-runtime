#!/usr/bin/env node
/**
 * Stream one prompt through the adapter and answer permission requests.
 *
 * This example plays the whole client side:
 * - it starts a tiny approval service (the "user" in human-in-the-loop);
 * - it POSTs to `/invocations` with `stream: true`;
 * - it prints SSE events as they arrive;
 * - when `dsh acp` asks for permission, the adapter calls the approval service
 *   and the answer is sent back into the ACP turn.
 *
 * Usage:
 *   node examples/stream-client.mjs "列一下当前目录" [--thoughts] [--session demo-1]
 *   node examples/stream-client.mjs "建一个文件" --reject
 *   node examples/stream-client.mjs "..." --ask
 *
 * Against a remote runtime:
 *   node examples/stream-client.mjs "..." --url https://host/invocations --api-key sk-...
 */

import http from 'node:http';
import { createInterface } from 'node:readline/promises';

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
const valueOptions = new Set(['--url', '--session', '--api-key']);
const positional = [];
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg.startsWith('--')) {
    if (valueOptions.has(arg)) {
      index += 1;
    }
    continue;
  }
  positional.push(arg);
}
const prompt = positional.join(' ').trim() || '用一句话介绍你自己，并列出当前目录。';
const url = readOption('--url') ?? process.env.DSH_ACP_RUNTIME_URL ?? 'http://127.0.0.1:8080/invocations';
const sessionId = readOption('--session') ?? `demo-${Date.now()}`;
const apiKey = readOption('--api-key') ?? process.env.AGENTARTS_API_KEY;
const showThoughts = flags.has('--thoughts');
const policy = flags.has('--ask') ? 'ask' : flags.has('--reject') ? 'reject' : 'allow';

const rl = policy === 'ask' ? createInterface({ input: process.stdin, output: process.stdout }) : null;

/**
 * @param {string} name
 * @returns {string | undefined}
 */
function readOption(name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

/**
 * @param {any} request
 * @returns {Promise<{ decision: string }>}
 */
async function decide(request) {
  const options = Array.isArray(request.options) ? request.options : [];
  const title = request.toolCall?.title ?? request.toolCall?.toolCallId ?? '未知工具';
  process.stderr.write(`\n🔐 审批请求: ${title}\n`);
  for (const option of options) {
    process.stderr.write(`   - ${String(option.kind).padEnd(13)} ${option.name}\n`);
  }
  if (policy === 'reject') {
    return { decision: 'reject_once' };
  }
  if (policy === 'ask' && rl !== null) {
    const answer = await rl.question('允许吗？(y/N) ');
    return { decision: /^y(es)?$/i.test(answer.trim()) ? 'allow_once' : 'reject_once' };
  }
  return { decision: 'allow_once' };
}

const approvalServer = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  let request;
  try {
    request = JSON.parse(body);
  } catch {
    request = {};
  }
  try {
    const answer = await decide(request);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ decision: 'reject_once', message: String(error?.message ?? error) }));
  }
});

await new Promise((resolve) => approvalServer.listen(0, '127.0.0.1', resolve));
const address = approvalServer.address();
const approvalUrl = `http://127.0.0.1:${address.port}/approve`;
process.stderr.write(`审批回调服务: ${approvalUrl}\n`);

const headers = { 'content-type': 'application/json', accept: 'text/event-stream' };
if (apiKey) {
  headers['x-api-key'] = apiKey;
}

let text = '';
let stopReason = null;

try {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt,
      sessionId,
      stream: true,
      permission: { mode: 'callback', callbackUrl: approvalUrl, timeoutMs: 120_000 },
    }),
  });
  if (!response.ok || response.body === null) {
    process.stderr.write(`调用失败: HTTP ${response.status} ${await response.text()}\n`);
    process.exitCode = 1;
  } else {
    const decoder = new TextDecoder();
    let buffer = '';
    const handle = (event) => {
      switch (event.type) {
        case 'session_ready':
          process.stderr.write(`会话: ${event.acpSessionId} cwd=${event.cwd}\n`);
          break;
        case 'text_delta':
          if (event.channel === 'message') {
            text += event.delta;
            process.stdout.write(event.delta);
          } else if (event.channel === 'thought' && showThoughts) {
            process.stdout.write(`\u001b[2m${event.delta}\u001b[0m`);
          }
          break;
        case 'text_correction':
          // DSH's committed text replaced the token view (e.g. abandoned retry).
          text = event.channel === 'message' ? event.text : text;
          process.stderr.write(`\n⚠ 文本校正（${event.channel}）: ${event.text}\n`);
          break;
        case 'tool_call':
          process.stdout.write(`\n🔧 ${event.title ?? event.toolCallId}\n`);
          break;
        case 'tool_call_update':
          process.stdout.write(`\n🔧 ${event.toolCallId} → ${event.status}\n`);
          break;
        case 'permission_request':
          process.stderr.write(`   已发出审批请求 ${event.requestId}\n`);
          break;
        case 'permission_resolved':
          process.stderr.write(
            `   审批结果: ${event.decision}${event.optionId ? ` (${event.optionId})` : ''} source=${event.source}\n`,
          );
          break;
        case 'usage':
          process.stderr.write(`\n（上下文 ${event.used}/${event.size}）\n`);
          break;
        case 'error':
          process.stderr.write(`\n❌ ${event.code}: ${event.message}\n`);
          break;
        case 'run_finished':
          stopReason = event.stopReason;
          break;
        default:
          break;
      }
    };

    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) {
            handle(JSON.parse(line.slice(5).trim()));
          }
        }
        index = buffer.indexOf('\n\n');
      }
    }
  }
} finally {
  rl?.close();
  await new Promise((resolve) => approvalServer.close(resolve));
}

process.stdout.write(
  `\n\n── stopReason: ${stopReason ?? 'unknown'}；会话 ${sessionId} 可继续复用 ──\n`,
);
