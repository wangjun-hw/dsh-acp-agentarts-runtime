#!/usr/bin/env node
/**
 * CLI entry point.
 *
 *   cp .env.example .env    # fill in keys
 *   npm start
 *
 * Configuration comes from `.env` in the current directory (or DSH_ENV_FILE)
 * and from process environment variables; explicit environment wins over .env.
 */

import { createAgentArtsServer } from './server.js';
import { resolveConfig } from './config.js';
import { loadDotEnv } from './env.js';
import { createLogger } from './logger.js';
import { delay } from './async-queue.js';

loadDotEnv();

const config = resolveConfig({});
const logger = createLogger({ level: config.logLevel, scope: 'dsh-acp-runtime' });

const { agent, run } = createAgentArtsServer({ ...config, logger });
const server = run();

/**
 * @param {string} value
 * @returns {string}
 */
function redactUrl(value) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return '(configured)';
  }
}

server.on('listening', () => {
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.runtime.port;
  logger.info('============================================================');
  logger.info(`DSH ACP × AgentArts runtime 已启动: http://127.0.0.1:${port}`);
  logger.info(`  POST /invocations   流式（SSE）或 stream:false 的 JSON 调用`);
  logger.info(`  GET  /ping          健康检查`);
  logger.info(`  dsh 命令            ${config.acp.command ?? '(default)'} ${(config.acp.args ?? ['acp']).join(' ')}`);
  logger.info(`  Token 流式          ${config.tokenStream ? '启用（DSH assistant-stream → ACP update）' : '禁用（使用提交块）'}`);
  logger.info(`  默认工作目录        ${config.defaultCwd}`);
  logger.info(
    `  网关 MCP            ${
      config.gateway?.mcpUrl ||
      (config.gateway?.gatewayId
        ? `gateway=${config.gateway.gatewayId} target=${config.gateway.targetName ?? config.gateway.targetId ?? '(auto)'}`
        : '未配置')
    }`.replace(/(https?:\/\/[^\s]+)/g, (match) => redactUrl(match)),
  );
  logger.info(
    `  浏览器工具          ${
      config.browser?.enabled
        ? `启用（资源 ${config.browser.browserName ?? '(未配置 DSH_AGENTARTS_BROWSER_NAME)'}，`
          + `${config.browser.authType ?? 'API_KEY'} 认证）`
        : '禁用（未设置 DSH_AGENTARTS_BROWSER_NAME 或 DSH_AGENTARTS_BROWSER_ENABLED=false）'
    }`,
  );
  logger.info(`  权限模式            ${config.permission.mode}`);
  if (config.permission.mode === 'callback') {
    logger.info(
      `  审批回调            ${config.permission.callbackUrl ?? '(未配置；权限请求将按 fallback=' + config.permission.fallback + ' 处理)'}`,
    );
  }
  logger.info(`  会话 TTL            ${config.sessionTtlMs}ms，最多 ${config.maxSessions} 个`);
  logger.info('============================================================');
});

let shuttingDown = false;
/**
 * @param {string} signal
 */
async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info(`收到 ${signal}，正在关闭...`);
  const closed = new Promise((resolve) => server.close(resolve));
  await Promise.race([closed, delay(5_000)]);
  try {
    await agent.dispose();
  } catch (error) {
    logger.warn(`关闭 ACP 连接失败: ${error?.message ?? error}`);
  }
  logger.info('已退出');
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('uncaughtException', (error) => {
  logger.error(`未捕获异常: ${error?.stack ?? error}`);
});
process.on('unhandledRejection', (reason) => {
  logger.error(`未处理的 Promise 拒绝: ${reason?.stack ?? reason}`);
});
