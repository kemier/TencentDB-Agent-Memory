/**
 * 客户端归因头提取 —— 与 responses-vllm-proxy `conn_id_middleware` 同一套约定：
 * `X-Client-Name`（客户端类型，如 vscode-acp / claude-code-acp / happier）+
 * `X-Client-Id`（进程级实例 id，8 hex）。
 *
 * 头值走与 proxy 侧相同的形状约束：printable ASCII、排除 `/` `[` `]`
 * （日志行 / tag 分隔符）、限长。不满足形状一律当作不存在（fail-closed，
 * 防日志注入）。提取结果挂在 ApiRequestContext 上，由 logApiTrace 合并进
 * 每条 stdout JSON（client_name / client_id 字段）。
 */
import type { IncomingHttpHeaders } from "node:http";

const MAX_NAME_LEN = 32;
const MAX_ID_LEN = 16;

function sanitize(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value || value.length > maxLen) return undefined;
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code === undefined || code < 0x21 || code > 0x7e) return undefined;
    if (ch === "/" || ch === "[" || ch === "]") return undefined;
  }
  return value;
}

export interface ClientIdentity {
  clientName?: string;
  clientId?: string;
}

/** 从入站 HTTP 头提取客户端归因；两个头都缺失/不合法时返回空对象。 */
const MAX_USER_LEN = 128;

/**
 * 入站 Langfuse user（`x-user-id`）。和 memory isolation 的 `user_id` 不是同一个值：
 * isolation user 留在请求体里，这个头只给 Langfuse Users 归因。
 * 形状约束与 proxy 的 `inbound_user_id` 一致；非法或缺失返回 undefined。
 */
export function extractLangfuseUserId(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers["x-user-id"];
  return sanitize(Array.isArray(raw) ? raw[0] : raw, MAX_USER_LEN);
}

/** 入站 W3C traceparent（透传给 proxy 的出站调用用）；非法/缺失返回 undefined。 */
export function extractTraceparent(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers["traceparent"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^\d{2}-[0-9a-f]{32}-[0-9a-f]{16}-\d{2}$/.test(trimmed) ? trimmed : undefined;
}

export function extractClientIdentity(headers: IncomingHttpHeaders): ClientIdentity {
  const out: ClientIdentity = {};
  const name = sanitize(headers["x-client-name"], MAX_NAME_LEN);
  const id = sanitize(headers["x-client-id"], MAX_ID_LEN);
  if (name) out.clientName = name;
  if (id) out.clientId = id;
  return out;
}