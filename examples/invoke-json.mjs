#!/usr/bin/env node
/**
 * Non-streaming invocation: one JSON result, no SSE.
 *
 * Usage:
 *   node examples/invoke-json.mjs "列一下当前目录"
 *   node examples/invoke-json.mjs "..." --url http://127.0.0.1:8080/invocations
 */

const argv = process.argv.slice(2);
const urlIndex = argv.indexOf('--url');
const url = urlIndex === -1 ? 'http://127.0.0.1:8080/invocations' : argv[urlIndex + 1];
const positional = [];
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--url') {
    index += 1;
    continue;
  }
  if (!argv[index].startsWith('--')) {
    positional.push(argv[index]);
  }
}
const prompt = positional.join(' ').trim() || '用一句话介绍你自己';

const response = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    prompt,
    sessionId: `json-demo-${Date.now()}`,
    stream: false,
    permission: { mode: 'allow' },
  }),
});

const body = await response.json();
console.log(JSON.stringify(body, null, 2));
if (!response.ok || body?.error) {
  process.exitCode = 1;
}
