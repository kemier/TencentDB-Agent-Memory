/**
 * HTTP API trace 请求上下文（AsyncLocalStorage）。
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface ApiRequestContext {
  requestId: string;
  route: string;
  module: string;
  instanceId?: string;
  userId?: string;
  /**
   * 入站 `x-user-id`（Langfuse user）。和 isolation `userId` 分开：后者是
   * memory 租户，前者才是 Langfuse Users 页的分组键。出站 proxy 调用原样转发。
   */
  langfuseUserId?: string;
  internal?: boolean;
  /**
   * 客户端归因（`X-Client-Name` / `X-Client-Id` 头，与 responses-vllm-proxy
   * 同一套约定）。由路由入口经 `extractClientIdentity` 提取；`logApiTrace`
   * 会把它合并进每条 stdout JSON（client_name / client_id）。
   */
  clientName?: string;
  clientId?: string;
  /**
   * 入站 W3C traceparent（透传字段）：emitter 把当前 trace 带进来时，网关对
   * proxy 的出站调用原样转发，proxy 的 inbound-join 会把这次 embedding /
   * summarization 挂进 emitter 的 trace，而不是孤立 trace。
   */
  traceparent?: string;
}

export const apiRequestStorage = new AsyncLocalStorage<ApiRequestContext>();

export function runWithApiRequestContext<T>(ctx: ApiRequestContext, fn: () => T): T {
  return apiRequestStorage.run(ctx, fn);
}

export function getApiRequestContext(): ApiRequestContext | undefined {
  return apiRequestStorage.getStore();
}
