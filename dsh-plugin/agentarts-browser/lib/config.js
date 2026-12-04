/**
 * Settings for the AgentArts browser plugin.
 *
 * Two configuration sources, one resolved shape:
 * - a `config` object from the loader row (a bundle's `cordis.patch.yml` or the
 *   profile patch layer), and
 * - `DSH_AGENTARTS_BROWSER_*` environment variables, which is how the ACP
 *   runtime adapter hands the plugin its per-deployment values.
 *
 * Explicit config wins over the environment; the environment wins over the
 * defaults below. Credentials are never logged.
 */

/** Default AgentArts browser session timeout, in seconds (the service default). */
export const DEFAULT_SESSION_TIMEOUT = 900;

/** Default idle window after which a sandbox session is stopped to release it. */
export const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;

/** Default cap for one screenshot kept as a model-facing image. */
export const DEFAULT_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

/** Default cap for tool text output. */
export const DEFAULT_MAX_TEXT_BYTES = 16_000;

const AUTH_TYPES = ['API_KEY', 'IAM'];

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function text(value, fallback = '') {
  if (value === undefined || value === null) {
    return fallback;
  }
  const trimmed = String(value).trim();
  return trimmed === '' ? fallback : trimmed;
}

/**
 * @param {unknown} value
 * @param {boolean} [fallback]
 * @returns {boolean}
 */
export function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const lowered = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'y'].includes(lowered)) {
    return true;
  }
  if (['0', 'false', 'no', 'off', 'n'].includes(lowered)) {
    return false;
  }
  return fallback;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} [min]
 * @param {number} [max]
 * @returns {number}
 */
export function parseInteger(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  if (min !== undefined && parsed < min) {
    return min;
  }
  if (max !== undefined && parsed > max) {
    return max;
  }
  return Math.trunc(parsed);
}

/**
 * Parse a comma or whitespace separated list into trimmed, unique, non-empty strings.
 *
 * @param {unknown} value
 * @returns {string[] | null}
 */
export function parseList(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const items = Array.isArray(value) ? value : String(value).split(/[\s,]+/u);
  const result = [];
  for (const item of items) {
    const entry = text(item);
    if (entry !== '' && !result.includes(entry)) {
      result.push(entry);
    }
  }
  return result.length > 0 ? result : null;
}

/**
 * `true`, `false`, or a CA bundle path, matching the SDK's `verify_ssl` argument.
 *
 * @param {unknown} value
 * @returns {boolean | string}
 */
export function parseVerifySsl(value) {
  if (value === undefined || value === null || value === '') {
    return true;
  }
  const raw = text(value);
  const lowered = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lowered)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(lowered)) {
    return false;
  }
  return raw;
}

/**
 * Resolve one deployment's browser settings.
 *
 * @param {Record<string, any>} [config] loader row config
 * @param {NodeJS.ProcessEnv} [env] environment to read
 * @returns {{
 *   region: string | null,
 *   dataEndpoint: string | null,
 *   authType: 'API_KEY' | 'IAM',
 *   apiKey: string | null,
 *   verifySsl: boolean | string,
 *   browserName: string | null,
 *   sessionName: string | null,
 *   sessionTimeout: number,
 *   viewport: Record<string, any> | null,
 *   allowedDomains: string[] | null,
 *   blockedDomains: string[] | null,
 *   idleTtlMs: number,
 *   screenshotDir: string | null,
 *   maxScreenshotBytes: number,
 *   maxTextBytes: number,
 *   sdkPath: string | null,
 *   sdkModule: unknown,
 *   debug: boolean,
 *   warnings: string[],
 * }}
 */
export function resolveSettings(config = {}, env = process.env) {
  const source = config !== null && typeof config === 'object' ? config : {};
  const warnings = [];

  const authTypeRaw = text(
    source.authType ?? env.DSH_AGENTARTS_BROWSER_AUTH_TYPE,
    'API_KEY',
  ).toUpperCase();
  let authType = 'API_KEY';
  if (AUTH_TYPES.includes(authTypeRaw)) {
    authType = /** @type {'API_KEY' | 'IAM'} */ (authTypeRaw);
  } else {
    warnings.push(`unknown authType "${authTypeRaw}"; falling back to API_KEY`);
  }

  const allowedDomains = parseList(
    source.allowedDomains ?? env.DSH_AGENTARTS_BROWSER_ALLOWED_DOMAINS,
  );
  const configuredBlocked = parseList(
    source.blockedDomains ?? env.DSH_AGENTARTS_BROWSER_BLOCKED_DOMAINS,
  );
  const blockedDomains =
    allowedDomains !== null && configuredBlocked !== null ? null : configuredBlocked;
  if (allowedDomains !== null && configuredBlocked !== null) {
    warnings.push(
      'allowedDomains and blockedDomains are mutually exclusive; blockedDomains was dropped',
    );
  }

  let viewport = source.viewport ?? null;
  if (viewport !== null && (typeof viewport !== 'object' || Array.isArray(viewport))) {
    warnings.push('viewport must be an object such as { width: 1280, height: 800 }');
    viewport = null;
  }

  const apiKey =
    text(source.apiKey) ||
    text(env.DSH_AGENTARTS_BROWSER_API_KEY) ||
    text(env.HUAWEICLOUD_SDK_BROWSER_API_KEY) ||
    null;

  return {
    region: text(source.region) || text(env.DSH_AGENTARTS_BROWSER_REGION) || null,
    // A configured endpoint wins; otherwise the plugin reads the browser
    // resource's access_endpoint, so most deployments configure nothing here.
    dataEndpoint:
      text(source.dataEndpoint) ||
      text(env.DSH_AGENTARTS_BROWSER_DATA_ENDPOINT) ||
      text(env.AGENTARTS_BROWSER_DATA_ENDPOINT) ||
      text(env.AGENTARTS_RUNTIME_DATA_ENDPOINT) ||
      null,
    authType,
    apiKey,
    verifySsl: parseVerifySsl(source.verifySsl ?? env.DSH_AGENTARTS_BROWSER_VERIFY_SSL),
    browserName: text(source.browserName) || text(env.DSH_AGENTARTS_BROWSER_NAME) || null,
    sessionName:
      text(source.sessionName) || text(env.DSH_AGENTARTS_BROWSER_SESSION_NAME) || null,
    sessionTimeout: parseInteger(
      source.sessionTimeout ?? env.DSH_AGENTARTS_BROWSER_SESSION_TIMEOUT,
      DEFAULT_SESSION_TIMEOUT,
      60,
      24 * 60 * 60,
    ),
    viewport,
    allowedDomains,
    blockedDomains,
    idleTtlMs: parseInteger(
      source.idleTtlMs ?? env.DSH_AGENTARTS_BROWSER_IDLE_TTL_MS,
      DEFAULT_IDLE_TTL_MS,
      30_000,
      24 * 60 * 60 * 1000,
    ),
    screenshotDir:
      text(source.screenshotDir) || text(env.DSH_AGENTARTS_BROWSER_SCREENSHOT_DIR) || null,
    maxScreenshotBytes: parseInteger(
      source.maxScreenshotBytes ?? env.DSH_AGENTARTS_BROWSER_MAX_SCREENSHOT_BYTES,
      DEFAULT_MAX_SCREENSHOT_BYTES,
      64 * 1024,
      32 * 1024 * 1024,
    ),
    maxTextBytes: parseInteger(
      source.maxTextBytes ?? env.DSH_AGENTARTS_BROWSER_MAX_TEXT_BYTES,
      DEFAULT_MAX_TEXT_BYTES,
      1024,
      256 * 1024,
    ),
    sdkPath: text(source.sdkPath) || text(env.AGENTARTS_SDK_PATH) || null,
    sdkModule: source.browserModule ?? null,
    debug: parseBoolean(source.debug ?? env.DSH_AGENTARTS_BROWSER_DEBUG, false),
    warnings,
  };
}
