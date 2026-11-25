import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadDotEnv, parseDotEnv } from '../src/env.js';

test('env parser: comments, export, quotes and inline comments', () => {
  const parsed = parseDotEnv(`
# comment
PORT=8080
export DSH_ACP_LOG_LEVEL=debug
EMPTY=
DOUBLE="line1\\nline2 # not comment"
SINGLE='literal # not comment'
INLINE=value # comment
EQUALS=a=b=c
`);
  assert.deepEqual(parsed, {
    PORT: '8080',
    DSH_ACP_LOG_LEVEL: 'debug',
    EMPTY: '',
    DOUBLE: 'line1\nline2 # not comment',
    SINGLE: 'literal # not comment',
    INLINE: 'value',
    EQUALS: 'a=b=c',
  });
});

test('env loader: existing environment wins, override is optional', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsh-env-test-'));
  const file = path.join(directory, '.env');
  writeFileSync(file, 'A=file\nB=file\n');
  try {
    const env = { A: 'process' };
    const result = loadDotEnv({ file, env });
    assert.equal(result.found, true);
    assert.equal(result.loaded, 1);
    assert.equal(env.A, 'process');
    assert.equal(env.B, 'file');

    const overridden = { A: 'process' };
    loadDotEnv({ file, env: overridden, override: true });
    assert.equal(overridden.A, 'file');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('env loader: missing file is not an error', () => {
  const env = {};
  const result = loadDotEnv({ file: path.join(os.tmpdir(), 'dsh-missing-env-file'), env });
  assert.equal(result.found, false);
  assert.equal(result.loaded, 0);
  assert.deepEqual(env, {});
});
