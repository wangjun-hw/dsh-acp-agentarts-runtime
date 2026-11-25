/**
 * Per-session system prompt store.
 *
 * The adapter writes one text file per ACP Session into a private temp
 * directory and passes that directory to the `dsh acp` child as
 * `DSH_SYSTEM_PROMPT_DIR`. The bundled DSH plugin
 * (`dsh-plugin/system-prompt-injector.mjs`) registers an agent-scoped
 * `systemPrompt` section whose text function reads the file at assembly time.
 *
 * This is deliberately not an MCP server: it avoids the MCP-instructions
 * attribution header, the default 32 KB MCP limit and one extra child process
 * per session, and can update the prompt on a reused session by rewriting the
 * file.
 */

import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { InputError } from './protocol.js';

/** Patch that mounts the per-session system-prompt injector. */
export const SYSTEM_PROMPT_PATCH = fileURLToPath(
  new URL('../dsh-plugin/system-prompt.patch.yml', import.meta.url),
);

/** Upper bound to avoid accidentally sending a huge system prompt. */
export const MAX_SYSTEM_PROMPT_BYTES = 256_000;

/** Supported ways to apply a system prompt. */
export const SYSTEM_PROMPT_MODES = ['append', 'replace', 'replace-all'];

/**
 * Normalize a mode name; aliases are accepted for JSON/camelCase callers.
 *
 * @param {unknown} value
 * @returns {'append' | 'replace' | 'replace-all'}
 */
export function normalizeSystemPromptMode(value) {
  if (value === undefined || value === null || value === '') {
    return 'append';
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'append' || normalized === 'add' || normalized === 'increment') {
    return 'append';
  }
  if (normalized === 'replace' || normalized === 'override') {
    return 'replace';
  }
  if (normalized === 'replace-all' || normalized === 'replaceall' || normalized === 'complete') {
    return 'replace-all';
  }
  throw new InputError(
    `systemPromptMode 非法: ${String(value)}（可选 append / replace / replace-all）`,
    { code: 'invalid_system_prompt_mode', data: { value: String(value) } },
  );
}

/**
 * @param {string} sessionId
 * @returns {string}
 */
function safeSessionId(sessionId) {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Validate a system prompt and return its UTF-8 byte size.
 *
 * @param {string} text
 * @returns {number}
 */
export function validateSystemPrompt(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new InputError('systemPrompt 不能为空', { code: 'invalid_system_prompt' });
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_SYSTEM_PROMPT_BYTES) {
    throw new InputError(
      `systemPrompt 过长（${bytes} 字节，上限 ${MAX_SYSTEM_PROMPT_BYTES} 字节）`,
      { code: 'system_prompt_too_large', data: { bytes, maxBytes: MAX_SYSTEM_PROMPT_BYTES } },
    );
  }
  return bytes;
}

export class SystemPromptStore {
  /**
   * @param {{ directory?: string }} [options]
   */
  constructor(options = {}) {
    this.dir =
      options.directory ??
      mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-system-prompts-'));
    if (options.directory !== undefined) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    }
  }

  /**
   * Write (or replace) the system prompt for one ACP session.
   *
   * @param {string} sessionId
   * @param {string} text
   * @param {'append' | 'replace' | 'replace-all'} [mode]
   * @returns {number} UTF-8 bytes of the prompt text
   */
  write(sessionId, text, mode = 'append') {
    const bytes = validateSystemPrompt(text);
    const normalizedMode = normalizeSystemPromptMode(mode);
    const file = this.fileFor(sessionId);
    writeFileSync(file, JSON.stringify({ text, mode: normalizedMode }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    return bytes;
  }

  /**
   * Remove the prompt for a closed session (missing file is fine).
   *
   * @param {string} sessionId
   */
  remove(sessionId) {
    try {
      unlinkSync(this.fileFor(sessionId));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  /**
   * @param {string} sessionId
   * @returns {string}
   */
  fileFor(sessionId) {
    return path.join(this.dir, `${safeSessionId(sessionId)}.json`);
  }

  /** Remove the whole private directory. */
  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
