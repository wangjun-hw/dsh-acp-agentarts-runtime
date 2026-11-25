#!/usr/bin/env node
/**
 * Obtain an AgentArts workload access token for local gateway testing.
 *
 * The AgentArts runtime normally forwards the `X-HW-AgentGateway-Workload-Access-Token`
 * it receives with each invocation. When calling the runtime locally (curl,
 * Postman, another script) there is no such header, so the gateway returns 401.
 *
 * This helper creates/reuses a local workload identity through the AgentArts
 * Identity service and prints a token. Set it as:
 *
 *   DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN=<token>
 *   npm start
 *
 * Requirements: HUAWEICLOUD_SDK_AK/SK and HUAWEICLOUD_SDK_REGION are configured.
 * Note: this creates a workload identity in AgentArts if one does not exist.
 */

import { IdentityClient } from '@huaweicloud/agentarts-sdk';
import { setUpLocalAuth } from '@huaweicloud/agentarts-sdk/sdk/identity';

const region =
  process.env.HUAWEICLOUD_SDK_REGION || process.env.HUAWEICLOUD_REGION || 'cn-north-4';

if (!process.env.HUAWEICLOUD_SDK_AK || !process.env.HUAWEICLOUD_SDK_SK) {
  console.error(
    '缺少 HUAWEICLOUD_SDK_AK / HUAWEICLOUD_SDK_SK；也可以直接在控制台使用网关 API Key。',
  );
  process.exitCode = 1;
} else {
  try {
    const client = new IdentityClient(region);
    const token = await setUpLocalAuth(client);
    console.log(token);
    console.error(
      '\n把上面的 token 作为 DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN；' +
        '若网关要求 X-Auth-Token，再设置 DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN_HEADER=X-Auth-Token。',
    );
  } catch (error) {
    console.error(`获取 workload access token 失败: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
