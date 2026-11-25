/**
 * Minimal `.env` loader (no external dependency).
 *
 * Existing process environment values win unless `override` is true, matching
 * common dotenv behavior. Supports comments, `export`, single/double quotes,
 * escaped characters in double quotes, and inline comments on unquoted values.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseDotEnv(text) {
  /** @type {Record<string, string>} */
  const values = {};
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('export ')) {
      line = line.slice('export '.length).trim();
    }
    const equals = line.indexOf('=');
    if (equals <= 0) {
      continue;
    }
    const key = line.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let value = line.slice(equals + 1).trim();
    if (value.startsWith('"')) {
      let result = '';
      for (let index = 1; index < value.length; index += 1) {
        const char = value[index];
        if (char === '"') {
          break;
        }
        if (char === '\\' && index + 1 < value.length) {
          const next = value[index + 1];
          if (next === 'n') {
            result += '\n';
          } else if (next === 'r') {
            result += '\r';
          } else if (next === 't') {
            result += '\t';
          } else if (next === '"' || next === '\\') {
            result += next;
          } else {
            result += next;
          }
          index += 1;
        } else {
          result += char;
        }
      }
      values[key] = result;
      continue;
    }
    if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      values[key] = end === -1 ? value.slice(1) : value.slice(1, end);
      continue;
    }
    // Unquoted: a # preceded by whitespace starts an inline comment.
    const comment = value.search(/\s#/);
    if (comment !== -1) {
      value = value.slice(0, comment).trimEnd();
    }
    values[key] = value;
  }

  return values;
}

/**
 * Load a `.env` file into an environment object.
 *
 * @param {object} [options]
 * @param {string} [options.file] explicit path; defaults to DSH_ENV_FILE or cwd/.env
 * @param {NodeJS.ProcessEnv} [options.env] target environment (default process.env)
 * @param {boolean} [options.override] overwrite existing keys
 * @returns {{ file: string, loaded: number, found: boolean }}
 */
export function loadDotEnv(options = {}) {
  const env = options.env ?? process.env;
  const file =
    options.file ??
    (env.DSH_ENV_FILE ? path.resolve(env.DSH_ENV_FILE) : path.resolve(process.cwd(), '.env'));
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { file, loaded: 0, found: false };
    }
    throw error;
  }
  const values = parseDotEnv(text);
  let loaded = 0;
  for (const [key, value] of Object.entries(values)) {
    if (options.override === true || env[key] === undefined) {
      env[key] = value;
      loaded += 1;
    }
  }
  return { file, loaded, found: true };
}
