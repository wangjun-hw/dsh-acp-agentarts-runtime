/**
 * Tiny leveled logger.
 *
 * Everything goes to stderr: the adapter's stdout belongs to the AgentArts
 * runtime's own logs, and we never want to accidentally look like protocol
 * traffic.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/**
 * @param {string} level
 * @returns {number}
 */
function levelWeight(level) {
  const normalized = String(level ?? '').toLowerCase();
  return LEVELS[normalized] ?? LEVELS.info;
}

/**
 * @typedef {object} Logger
 * @property {(message: string, extra?: unknown) => void} debug
 * @property {(message: string, extra?: unknown) => void} info
 * @property {(message: string, extra?: unknown) => void} warn
 * @property {(message: string, extra?: unknown) => void} error
 * @property {(scope: string) => Logger} child
 */

/**
 * Create a stderr logger.
 *
 * @param {{ level?: string, scope?: string, timestamps?: boolean }} [options]
 * @returns {Logger}
 */
export function createLogger(options = {}) {
  const scope = options.scope ?? 'dsh-acp';
  const threshold = levelWeight(options.level ?? process.env.DSH_ACP_LOG_LEVEL ?? 'info');
  const timestamps = options.timestamps ?? true;

  /** @param {'debug'|'info'|'warn'|'error'} level @param {string} message @param {unknown} [extra] */
  const write = (level, message, extra) => {
    if (levelWeight(level) < threshold) {
      return;
    }
    const time = timestamps ? `${new Date().toISOString()} ` : '';
    const suffix = extra === undefined ? '' : ` ${formatExtra(extra)}`;
    process.stderr.write(`${time}[${scope}] ${level.toUpperCase()} ${message}${suffix}\n`);
  };

  return {
    debug: (message, extra) => write('debug', message, extra),
    info: (message, extra) => write('info', message, extra),
    warn: (message, extra) => write('warn', message, extra),
    error: (message, extra) => write('error', message, extra),
    child: (childScope) =>
      createLogger({ level: options.level, scope: `${scope}/${childScope}`, timestamps }),
  };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function formatExtra(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Logger that discards everything (used by tests and as a safe default). */
export const silentLogger = createLogger({ level: 'silent' });
