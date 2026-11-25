/**
 * Shared ACP protocol vocabulary and small pure helpers.
 *
 * The shapes below follow ACP v1 as implemented by `@deepseek-ai/dsh-acp`
 * (DeepSeek Harness 0.2.2). They are intentionally duplicated as JSDoc types
 * instead of pulling in the ACP SDK: the adapter only needs a handful of
 * methods, and staying dependency-free keeps deployment small.
 */

/** ACP protocol version implemented by `dsh acp`. */
export const ACP_PROTOCOL_VERSION = 1;

/** ACP stop reasons returned by `session/prompt`. */
export const STOP_REASONS = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'];

/** Permission option kinds defined by ACP v1. */
export const PERMISSION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];

/** Supported permission handling modes for the adapter. */
export const PERMISSION_MODES = ['callback', 'allow', 'reject', 'cancel'];

/** @typedef {'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'} PermissionKind */

/**
 * @typedef {object} PermissionOption
 * @property {string} optionId
 * @property {string} name
 * @property {PermissionKind} kind
 */

/**
 * @typedef {object} PermissionOutcome
 * @property {'cancelled'} [outcome]
 * @property {string} [optionId]
 */

/**
 * @typedef {object} PermissionDecision
 * @property {'allow' | 'reject' | 'cancel'} decision
 * @property {string | null} optionId
 * @property {PermissionOption | null} option
 * @property {{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' } }} response
 */

/**
 * Error carrying an AgentArts-friendly code and HTTP status.
 */
export class AdapterError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, statusCode?: number, data?: unknown, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AdapterError';
    this.code = options.code ?? 'adapter_error';
    this.statusCode = options.statusCode ?? 500;
    this.data = options.data;
  }
}

/** Invalid invocation payload (HTTP 400). */
export class InputError extends AdapterError {
  /** @param {string} message @param {{ code?: string, data?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, { code: options.code ?? 'invalid_payload', statusCode: 400, data: options.data });
    this.name = 'InputError';
  }
}

/** Session related conflict (HTTP 409/503). */
export class SessionError extends AdapterError {
  /** @param {string} message @param {{ code?: string, statusCode?: number, data?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, {
      code: options.code ?? 'session_error',
      statusCode: options.statusCode ?? 409,
      data: options.data,
    });
    this.name = 'SessionError';
  }
}

/**
 * Lower-case a value without separators, for tolerant enum parsing.
 *
 * @param {unknown} value
 * @returns {string}
 */
function canonical(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/**
 * Pick the permission option that best matches a decision.
 *
 * ACP option ids are opaque, so the adapter always selects by `kind`.
 *
 * @param {PermissionOption[]} options
 * @param {'allow' | 'reject' | 'cancel'} decision
 * @param {PermissionKind | null} [preferredKind]
 * @returns {PermissionOption | null}
 */
export function selectPermissionOption(options, decision, preferredKind = null) {
  if (!Array.isArray(options) || options.length === 0 || decision === 'cancel') {
    return null;
  }
  if (preferredKind !== null) {
    const preferred = options.find((option) => option?.kind === preferredKind);
    if (preferred !== undefined) {
      return preferred;
    }
  }
  const allow = ['allow_once', 'allow_always'];
  const reject = ['reject_once', 'reject_always'];
  const order = decision === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of order) {
    const hit = options.find((option) => option?.kind === kind);
    if (hit !== undefined) {
      return hit;
    }
  }
  for (const option of options) {
    if (decision === 'allow' && allow.includes(option?.kind)) {
      return option;
    }
    if (decision === 'reject' && reject.includes(option?.kind)) {
      return option;
    }
  }
  return null;
}

/**
 * Build an ACP `session/request_permission` response for a decision.
 *
 * @param {'allow' | 'reject' | 'cancel'} decision
 * @param {PermissionOption[]} options
 * @param {PermissionKind | null} [preferredKind]
 * @returns {PermissionDecision}
 */
export function decisionFor(decision, options, preferredKind = null) {
  const option = selectPermissionOption(options, decision, preferredKind);
  if (option === null) {
    return {
      decision: 'cancel',
      optionId: null,
      option: null,
      response: { outcome: { outcome: 'cancelled' } },
    };
  }
  return {
    decision,
    optionId: option.optionId,
    option,
    response: { outcome: { outcome: 'selected', optionId: option.optionId } },
  };
}

/**
 * Normalize a decision from a callback / hook into an ACP response.
 *
 * Accepted forms:
 * - `"allow_once" | "allow" | "reject" | "cancel" | ...`
 * - `{ decision: "allow" }`, `{ outcome: "reject" }`, `{ optionId: "..." }`
 * - `{ outcome: { outcome: "selected", optionId: "..." } }` (raw ACP response)
 * - `true` / `false`
 *
 * Returns `null` for an unrecognizable value so callers can fall back.
 *
 * @param {unknown} input
 * @param {PermissionOption[]} options
 * @returns {PermissionDecision | null}
 */
export function normalizePermissionDecision(input, options) {
  if (input === null || input === undefined) {
    return null;
  }
  if (typeof input === 'boolean') {
    return decisionFor(input ? 'allow' : 'reject', options);
  }
  if (typeof input === 'string') {
    return decisionFromKeyword(input, options);
  }
  if (typeof input !== 'object') {
    return null;
  }

  const record = /** @type {Record<string, any>} */ (input);

  if (record.outcome !== undefined) {
    if (typeof record.outcome === 'string') {
      if (canonical(record.outcome) === 'selected' && typeof record.optionId === 'string') {
        return decisionFromOptionId(record.optionId, options);
      }
      return decisionFromKeyword(record.outcome, options);
    }
    if (record.outcome !== null && typeof record.outcome === 'object') {
      const outcome = /** @type {Record<string, any>} */ (record.outcome);
      if (outcome.outcome === 'cancelled') {
        return decisionFor('cancel', options);
      }
      if (outcome.outcome === 'selected' && typeof outcome.optionId === 'string') {
        return decisionFromOptionId(outcome.optionId, options);
      }
    }
  }

  if (typeof record.optionId === 'string') {
    return decisionFromOptionId(record.optionId, options);
  }

  const keyword = record.decision ?? record.action ?? record.choice ?? record.result ?? record.allowed;
  if (typeof keyword === 'boolean') {
    return decisionFor(keyword ? 'allow' : 'reject', options);
  }
  if (keyword !== undefined && keyword !== null) {
    return decisionFromKeyword(keyword, options);
  }

  return null;
}

/**
 * @param {string} keyword
 * @param {PermissionOption[]} options
 * @returns {PermissionDecision | null}
 */
function decisionFromKeyword(keyword, options) {
  const value = canonical(keyword);
  switch (value) {
    case 'allow':
    case 'allowed':
    case 'approve':
    case 'approved':
    case 'yes':
    case 'true':
    case 'accept':
    case 'selected':
    case 'allowonce':
      return decisionFor('allow', options, value === 'allowonce' ? 'allow_once' : null);
    case 'allowalways':
      return decisionFor('allow', options, 'allow_always');
    case 'reject':
    case 'rejected':
    case 'deny':
    case 'denied':
    case 'no':
    case 'false':
    case 'decline':
    case 'rejectonce':
      return decisionFor('reject', options, value === 'rejectonce' ? 'reject_once' : null);
    case 'rejectalways':
      return decisionFor('reject', options, 'reject_always');
    case 'cancel':
    case 'cancelled':
    case 'canceled':
    case 'dismiss':
    case 'dismissed':
    case 'abort':
      return decisionFor('cancel', options);
    default:
      return null;
  }
}

/**
 * @param {string} optionId
 * @param {PermissionOption[]} options
 * @returns {PermissionDecision | null}
 */
function decisionFromOptionId(optionId, options) {
  const option = Array.isArray(options) ? options.find((item) => item?.optionId === optionId) : undefined;
  if (option === undefined) {
    return null;
  }
  const decision = option.kind === 'allow_once' || option.kind === 'allow_always' ? 'allow' : 'reject';
  return {
    decision,
    optionId: option.optionId,
    option,
    response: { outcome: { outcome: 'selected', optionId: option.optionId } },
  };
}

/**
 * Flatten the two shapes ACP uses for select options: a flat list, or groups
 * (`{ group, options: [...] }`) for grouped model pickers.
 *
 * @param {any} configOption
 * @returns {Array<{ value: string, name?: string }>}
 */
export function flattenSelectOptions(configOption) {
  const raw = Array.isArray(configOption?.options) ? configOption.options : [];
  const flat = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    if (Array.isArray(entry.options)) {
      for (const child of entry.options) {
        if (child !== null && typeof child === 'object') {
          flat.push(child);
        }
      }
    } else {
      flat.push(entry);
    }
  }
  return flat.filter((entry) => typeof entry.value === 'string');
}

/**
 * Resolve a user-facing config value to the opaque value ACP expects.
 *
 * Accepts either the exact opaque `value` or a case-insensitive option name.
 *
 * @param {any[]} configOptions
 * @param {string} configId
 * @param {unknown} value
 * @returns {unknown}
 */
export function resolveConfigValue(configOptions, configId, value) {
  if (typeof value !== 'string') {
    return value;
  }
  const configOption = Array.isArray(configOptions)
    ? configOptions.find((item) => item?.id === configId)
    : undefined;
  if (configOption === undefined || configOption.type !== 'select') {
    return value;
  }
  const flat = flattenSelectOptions(configOption);
  if (flat.some((entry) => entry.value === value)) {
    return value;
  }
  const byName = flat.find(
    (entry) => typeof entry.name === 'string' && entry.name.toLowerCase() === value.toLowerCase(),
  );
  return byName?.value ?? value;
}

/**
 * Render config options for logs (name instead of opaque value where possible).
 *
 * @param {any[]} configOptions
 * @returns {string}
 */
export function describeConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) {
    return '';
  }
  return configOptions
    .map((option) => {
      const current = option?.currentValue ?? '';
      const flat = flattenSelectOptions(option);
      const hit = flat.find((entry) => entry.value === current);
      return `${option?.id ?? '?'}=${hit?.name ?? (current || '(default)')}`;
    })
    .join(', ');
}

/**
 * Extract the text of an ACP content block.
 *
 * @param {any} content
 * @returns {string}
 */
export function contentText(content) {
  if (content === null || typeof content !== 'object') {
    return '';
  }
  if (content.type === 'text') {
    return typeof content.text === 'string' ? content.text : '';
  }
  return '';
}
