/**
 * Translate ACP `session/update` payloads into the adapter's stable stream
 * events.
 *
 * The wire protocol is intentionally close to ACP: clients that already speak
 * ACP can ignore this mapping, while AgentArts/SSE clients get a small,
 * documented vocabulary (`text_delta`, `tool_call`, `permission_request`, ...).
 */

import { contentText } from './protocol.js';

/**
 * Remove `undefined` fields so JSON frames stay compact.
 *
 * @param {Record<string, any>} value
 * @returns {Record<string, any>}
 */
function compact(value) {
  /** @type {Record<string, any>} */
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      result[key] = item;
    }
  }
  return result;
}

/**
 * Stateful mapper: one instance per prompt run.
 */
export class UpdateMapper {
  /** @type {Map<string, string | null>} open channel -> messageId */
  #open = new Map();
  #includeRaw;

  /**
   * @param {{ includeRaw?: boolean }} [options]
   */
  constructor(options = {}) {
    this.#includeRaw = options.includeRaw === true;
  }

  /**
   * Map one ACP update to zero or more stream events.
   *
   * @param {any} update
   * @returns {Array<Record<string, any>>}
   */
  push(update) {
    if (update === null || typeof update !== 'object') {
      return [];
    }
    const kind = update.sessionUpdate;
    const raw = this.#includeRaw ? { raw: update } : {};

    switch (kind) {
      case 'agent_message_chunk':
        return this.#chunk(update, 'message', raw);
      case 'agent_thought_chunk':
        return this.#chunk(update, 'thought', raw);
      case 'user_message_chunk':
        return this.#chunk(update, 'user', raw);

      case 'tool_call':
        return [
          compact({
            type: 'tool_call',
            toolCallId: update.toolCallId,
            title: update.title,
            name: update.name ?? null,
            kind: update.kind,
            status: update.status,
            content: update.content,
            locations: update.locations,
            rawInput: update.rawInput,
            ...raw,
          }),
        ];

      case 'tool_call_update':
        return [
          compact({
            type: 'tool_call_update',
            toolCallId: update.toolCallId,
            title: update.title,
            name: update.name ?? null,
            kind: update.kind,
            status: update.status,
            content: update.content,
            rawInput: update.rawInput,
            rawOutput: update.rawOutput,
            ...raw,
          }),
        ];

      case 'usage_update':
        return [
          compact({
            type: 'usage',
            used: update.used,
            size: update.size,
            cost: update.cost,
            ...raw,
          }),
        ];

      case 'config_option_update':
        return [
          compact({
            type: 'config_option_update',
            configOptions: update.configOptions ?? update,
            ...raw,
          }),
        ];

      case 'session_info_update':
        return [
          compact({
            type: 'session_info',
            title: update.title,
            updatedAt: update.updatedAt,
            ...raw,
          }),
        ];

      case 'available_commands_update':
        return [
          compact({
            type: 'available_commands',
            availableCommands: update.availableCommands,
            ...raw,
          }),
        ];

      case 'current_mode_update':
        return [
          compact({
            type: 'mode',
            currentModeId: update.currentModeId,
            ...raw,
          }),
        ];

      case 'plan':
      case 'plan_update':
      case 'plan_removed':
        return [
          compact({
            type: 'plan',
            sessionUpdate: kind,
            entries: update.entries,
            ...raw,
          }),
        ];

      case 'compaction_update':
        return [
          compact({
            type: 'compaction',
            status: update.status,
            compactionId: update.compactionId,
            ...raw,
          }),
        ];

      default:
        return [
          compact({
            type: 'update',
            sessionUpdate: kind,
            update,
            ...raw,
          }),
        ];
    }
  }

  /** Close any open text message (called when the turn settles). */
  finish() {
    /** @type {Array<Record<string, any>>} */
    const events = [];
    for (const [channel, messageId] of this.#open) {
      events.push({ type: 'text_end', channel, messageId });
    }
    this.#open.clear();
    return events;
  }

  /**
   * @param {any} update
   * @param {'message' | 'thought' | 'user'} channel
   * @param {Record<string, any>} raw
   * @returns {Array<Record<string, any>>}
   */
  #chunk(update, channel, raw) {
    const messageId = typeof update.messageId === 'string' ? update.messageId : null;
    /** @type {Array<Record<string, any>>} */
    const events = [];
    const openId = this.#open.get(channel);
    const isOpen = this.#open.has(channel);

    if (!isOpen || openId !== messageId) {
      if (isOpen) {
        events.push({ type: 'text_end', channel, messageId: openId });
      }
      this.#open.set(channel, messageId);
      events.push({ type: 'text_start', channel, messageId });
    }

    const text = contentText(update.content);
    if (text !== '') {
      events.push(compact({ type: 'text_delta', channel, delta: text, messageId, ...raw }));
    } else if (update.content !== null && update.content !== undefined) {
      events.push(
        compact({ type: 'content', channel, content: update.content, messageId, ...raw }),
      );
    }
    return events;
  }
}
