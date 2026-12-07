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
  internal?: boolean;
  /**
   * 客户端归因（`X-Client-Name` / `X-Client-Id` 头，与 responses-vllm-proxy
   * 同一套约定）。由路由入口经 `extractClientIdentity` 提取；`logApiTrace`
   * 会把它合并进每条 stdout JSON（client_name / client_id）。
   */
  clientName?: string;
  clientId?: string;
}

export const apiRequestStorage = new AsyncLocalStorage<ApiRequestContext>();

export function runWithApiRequestContext<T>(ctx: ApiRequestContext, fn: () => T): T {
  return apiRequestStorage.run(ctx, fn);
}

export function getApiRequestContext(): ApiRequestContext | undefined {
  return apiRequestStorage.getStore();
}
