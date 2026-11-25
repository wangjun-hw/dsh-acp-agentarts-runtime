/**
 * AgentArts Runtime wiring.
 *
 * `/invocations` accepts a JSON body. With `stream: true` (the default) the
 * handler returns an async generator, which the SDK turns into SSE frames;
 * with `stream: false` it returns one JSON result. `/ping` reflects whether any
 * prompt turn is in flight.
 */

import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk';
import { JsonResponse } from '@huaweicloud/agentarts-sdk/sdk/runtime';

import { DshAcpAgent } from './agent.js';
import { AdapterError } from './protocol.js';

/**
 * @param {unknown} error
 * @returns {import('@huaweicloud/agentarts-sdk/sdk/runtime').JsonResponse}
 */
function errorResponse(error) {
  const adapterError =
    error instanceof AdapterError
      ? error
      : error?.name === 'AcpError' || typeof error?.code === 'number'
        ? new AdapterError(error instanceof Error ? error.message : String(error), {
            code: 'acp_error',
            statusCode: 502,
            data: { acpCode: error?.code, data: error?.data },
            cause: error,
          })
        : new AdapterError(error instanceof Error ? error.message : String(error), {
            code: 'internal_error',
            statusCode: 500,
            cause: error,
          });
  return new JsonResponse({
    statusCode: adapterError.statusCode,
    content: {
      error: {
        code: adapterError.code,
        message: adapterError.message,
        ...(adapterError.data === undefined ? {} : { data: adapterError.data }),
      },
    },
  });
}

/**
 * Create the AgentArts runtime app plus the DSH ACP agent behind it.
 *
 * @param {Record<string, any>} [options] see `resolveConfig` (`src/config.js`)
 */
export function createAgentArtsServer(options = {}) {
  const agent = options.agent ?? new DshAcpAgent(options);
  const config = agent.config;
  const logger = config.logger;

  const app = new AgentArtsRuntimeApp({
    debug: config.runtime.debug,
    maxConcurrency: config.runtime.maxConcurrency,
    lifespan: {
      onStartup: async () => {
        if (!config.eager) {
          return;
        }
        try {
          await agent.start();
        } catch (error) {
          // Keep serving /ping = Unhealthy so the control plane can see the
          // failure instead of a half-ready process.
          logger.error(`ACP 预连接失败: ${error?.message ?? error}`);
        }
      },
      onShutdown: async () => {
        await agent.dispose();
      },
    },
  });

  /**
   * @param {any} payload
   * @param {{ requestId?: string | null, sessionId?: string | null }} [context]
   */
  async function handle(payload, context) {
    let plan;
    try {
      plan = agent.plan(payload, context);
    } catch (error) {
      return errorResponse(error);
    }

    if (plan.action !== 'prompt') {
      try {
        return await agent.manage(plan);
      } catch (error) {
        return errorResponse(error);
      }
    }

    let prepared;
    try {
      prepared = await agent.prepare(plan);
    } catch (error) {
      return errorResponse(error);
    }

    if (plan.stream) {
      return agent.stream(prepared);
    }
    try {
      return await agent.invoke(prepared);
    } catch (error) {
      return errorResponse(error);
    }
  }

  app.entrypoint(handle);
  app.ping(() => agent.ping());

  return {
    app,
    agent,
    /**
     * Start the HTTP server. Omit both arguments to use `AGENTARTS_BIND_IP` /
     * `PORT` (or the SDK defaults).
     *
     * @param {string | null} [host]
     * @param {number} [port]
     */
    run(host, port) {
      return app.run(host ?? config.runtime.host, port ?? config.runtime.port);
    },
  };
}
