/**
 * dsh-agentarts-browser — drive a Huawei Cloud AgentArts cloud browser from
 * DeepSeek Harness.
 *
 * Two Host tools are registered:
 * - `agentarts_browser` starts one managed browser session per conversation and
 *   exposes navigation, input, page inspection and screenshots; and
 * - `agentarts_browser_admin` manages browser resources and saved profiles.
 *
 * The plugin imports no DeepSeek Harness package, so the same file works when
 * the ACP runtime mounts it through a `--patch` overlay and when it is installed
 * into a profile as a bundle. It also declares no `Config` schema: values come
 * from the loader row's `config` and from `DSH_AGENTARTS_BROWSER_*` environment
 * variables, resolved by `lib/config.js`.
 *
 * The AgentArts SDK itself is resolved lazily (see `lib/sdk.js`), so a missing
 * build is a recoverable tool error rather than a plugin load failure.
 */

import { resolveSettings } from './lib/config.js';
import { createBrowserClassLoader } from './lib/sdk.js';
import { BrowserSessionManager } from './lib/session-manager.js';
import { buildAdminTool, buildBrowserTool } from './lib/tools.js';

/** Plugin name shown in the composed loader tree. */
export const name = 'agentarts-browser';

/** The tool registry is required; nothing else is injected. */
export const inject = ['tools'];

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function enabled(value) {
  if (value === undefined || value === null || value === '') {
    return true;
  }
  const text = String(value).trim().toLowerCase();
  return !['0', 'false', 'no', 'off', 'n'].includes(text);
}

/**
 * @param {string} level
 * @param {string} message
 */
function log(level, message) {
  try {
    process.stderr.write(`[agentarts-browser] ${level} ${message}\n`);
  } catch {
    // Diagnostics are best-effort.
  }
}

/**
 * Mount the browser tools.
 *
 * @param {any} ctx cordis context
 * @param {Record<string, any>} [config] loader row config
 */
export function apply(ctx, config = {}) {
  if (!enabled(process.env.DSH_AGENTARTS_BROWSER_ENABLED)) {
    return;
  }

  const settings = resolveSettings(config, process.env);
  for (const warning of settings.warnings ?? []) {
    log('warn', warning);
  }

  const logger = {
    debug: settings.debug ? (message) => log('debug', String(message)) : undefined,
    warn: (message) => log('warn', String(message)),
  };

  const manager = new BrowserSessionManager({
    settings,
    loadBrowserClass: createBrowserClassLoader({
      sdkModule: settings.sdkModule,
      sdkPath: settings.sdkPath,
    }),
    logger,
  });

  const registered = [];
  for (const tool of [
    buildBrowserTool({ manager, settings, ctx }),
    buildAdminTool({ manager, settings }),
  ]) {
    registered.push(ctx.tools.register(tool));
  }

  const stopSweeper = manager.startIdleSweeper();

  const dispose = () => {
    stopSweeper();
    for (const unregister of registered) {
      if (typeof unregister === 'function') {
        unregister();
      }
    }
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose);
  }
}
