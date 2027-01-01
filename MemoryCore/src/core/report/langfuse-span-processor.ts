/**
 * Langfuse 过滤型 SpanProcessor（门面层）。
 *
 * 只转发 LLM 相关的 span（ai.* / gen_ai.* 前缀）到 Langfuse OTLP 端点，
 * 其他工程调用 span 被丢弃，避免流量过大。
 *
 * 设计原则：
 * - 不影响现有 span 生命周期
 * - exporter 失败时静默忽略
 * - 配置缺失时 graceful degradation
 *
 * 公开 API 签名保持不变，调用方无需修改。
 * 具体实现由 ILLMTraceBackend 提供。
 */

import { getApiRequestContext } from "../../api-trace/api-request-context.js";
import { getObservabilityBackend } from "./factory.js";
import { ROUTE_SPAN_NAME_SET } from "./otlp-backend.js";
import { TASK_SPAN_NAMES } from "./traced-task-executor.js";
import { SKILL_EXTRACT_SPAN_NAME } from "../skill/skill-extract-trace.js";
import type { ISpanProcessor } from "./types.js";

/**
 * Pipeline 任务 span 名集合（所有者 traced-task-executor 导出，勿手抄）。
 * 任务 span 是其 LLM 子 span 的父节点：丢弃它而放行子 span 会在 Langfuse
 * 留下悬空 parent id（2026-12-11 实测：extraction trace 根节点缺失）。
 */
const TASK_SPAN_NAME_SET = new Set(Object.values(TASK_SPAN_NAMES));

/**
 * HTTP 路由 SERVER span 名集合（所有者 otlp-backend 导出，勿手抄）。它们是
 * 请求内 gen_ai.* 子 span 的 trace 拓扑父节点（如 recall → gen_ai.embeddings）：
 * 丢弃即悬空。请求级 span、每 API 调用一条（/health 已跳过），放行不违背
 * 本过滤器压制内部工程 span 流量的初衷。
 */

// ============================
// 配置类型（保持向后兼容导出）
// ============================

export interface LangfuseConfigEnabled {
  enabled: true;
  host: string;
  publicKey: string;
  secretKey: string;
}

export interface LangfuseConfigDisabled {
  enabled: false;
}

export type LangfuseConfig = LangfuseConfigEnabled | LangfuseConfigDisabled;

// ============================
// 配置解析（保持向后兼容导出）
// ============================

/**
 * 从环境变量解析 Langfuse 配置。
 *
 * 环境变量：
 * - LANGFUSE_ENABLED    : "true" 启用（默认 "false"）
 * - LANGFUSE_HOST       : Langfuse 实例地址（如 http://langfuse.example.local:3000）
 * - LANGFUSE_PUBLIC_KEY : 公钥
 * - LANGFUSE_SECRET_KEY : 私钥
 *
 * 任何必要配置缺失时返回 { enabled: false }。
 */
export function parseLangfuseConfig(): LangfuseConfig {
  const enabled = process.env.LANGFUSE_ENABLED === "true";
  if (!enabled) {
    return { enabled: false };
  }

  const host = process.env.LANGFUSE_HOST;
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;

  // 任何必要配置缺失时 graceful degradation
  if (!host || !publicKey || !secretKey) {
    return { enabled: false };
  }

  return { enabled: true, host, publicKey, secretKey };
}

// ============================
// Span 过滤逻辑（保持向后兼容导出）
// ============================

/**
 * 判断 span 是否为 LLM 相关。
 *
 * 放行规则（Vercel AI SDK 的 experimental_telemetry 产生的 span）：
 * - `ai.*`     : ai.generateText, ai.streamText, ai.toolCall, ai.generateObject 等
 * - `gen_ai.*` : gen_ai.chat, gen_ai.embeddings 等（OpenTelemetry GenAI 语义约定）
 *
 * 其他所有 span（gateway.*, core.*, queue.*, http.* 等）被过滤。
 */
export function isLLMRelatedSpan(spanName: string): boolean {
  if (!spanName) return false;
  return spanName.startsWith("ai.") || spanName.startsWith("gen_ai.");
}

// ============================
// Vercel AI SDK metadata → Langfuse OTel 原生属性 映射
// ============================

/**
 * Vercel AI SDK 会把 experimental_telemetry.metadata 里每个 key 序列化为
 * `ai.telemetry.metadata.<key>` 前缀的 span attribute。但当我们**直接**用
 * OTLP HTTP exporter 发到 Langfuse（不经过官方 Langfuse SDK 桥），Langfuse
 * 只识别其原生约定的属性名（见 https://langfuse.com/integrations/native/opentelemetry）。
 *
 * 为让 Langfuse UI 上的 Trace name / SessionId / UserId / Tags 生效，
 * 这里把 AI SDK 的 metadata 键翻译成 Langfuse 原生键。
 *
 * 映射规则（源缺失或空值时不写目标；目标已存在时不覆盖）：
 *   ai.telemetry.metadata.langfuseTraceName  → langfuse.trace.name
 *   ai.telemetry.metadata.sessionId          → langfuse.session.id
 *   ai.telemetry.metadata.userId             → langfuse.user.id
 *   ai.telemetry.metadata.tags               → langfuse.trace.tags
 *
 * 返回**新对象**，包含所有原属性 + 增补的 langfuse.* 键。不修改入参。
 */
export function mapAiTelemetryToLangfuseAttrs(
  attrs: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (!attrs || typeof attrs !== "object") return {};
  const out: Record<string, unknown> = { ...attrs };

  const setIfAbsent = (
    targetKey: string,
    sourceKey: string,
    check: (v: unknown) => boolean,
  ): void => {
    if (out[targetKey] !== undefined) return; // 尊重用户显式设置
    const v = attrs[sourceKey];
    if (v === undefined || v === null) return;
    if (!check(v)) return;
    out[targetKey] = v;
  };

  const nonEmptyStr = (v: unknown): boolean =>
    typeof v === "string" && v.length > 0;
  const nonEmptyArr = (v: unknown): boolean =>
    Array.isArray(v) && v.length > 0;

  setIfAbsent(
    "langfuse.trace.name",
    "ai.telemetry.metadata.langfuseTraceName",
    nonEmptyStr,
  );
  setIfAbsent(
    "langfuse.session.id",
    "ai.telemetry.metadata.sessionId",
    nonEmptyStr,
  );
  setIfAbsent(
    "langfuse.user.id",
    "ai.telemetry.metadata.userId",
    nonEmptyStr,
  );
  setIfAbsent(
    "langfuse.trace.tags",
    "ai.telemetry.metadata.tags",
    nonEmptyArr,
  );

  // Langfuse's Model column prefers langfuse.observation.model.name, then
  // gen_ai.request.model, then gen_ai.response.model. This local instance
  // currently displays gen_ai.response.model when it is present, so a
  // successful call shows the proxy backend name while a failed call (no
  // response model) shows the requested alias. Pin the requested model so
  // both paths report the name the stage actually asked for.
  if (out["langfuse.observation.model.name"] === undefined) {
    const requested = attrs["gen_ai.request.model"] ?? attrs["ai.model.id"];
    if (typeof requested === "string" && requested.length > 0) {
      out["langfuse.observation.model.name"] = requested;
    }
  }

  return out;
}

/**
 * 请求内的 gen_ai span 由 AI SDK 创建，自己不带 Langfuse user。
 * 入站 x-user-id 已经放进 ApiRequestContext，导出前补上，Users 页才能
 * 把 MemoryCore 的子 span 归到同一个用户。已有 user 的 span 不覆盖。
 */
export function stampRequestUser(
  attrs: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = attrs && typeof attrs === "object" ? { ...attrs } : {};
  if (typeof out["langfuse.user.id"] === "string" && out["langfuse.user.id"]) return out;
  const userId = getApiRequestContext()?.langfuseUserId;
  if (userId) out["langfuse.user.id"] = userId;
  return out;
}

/**
 * 计费正主是网关(vllm-proxy):它的 span 对每笔上游调用都带服务端真实 usage。
 * MemoryCore 的 ai.* span 若把 usage 也转发给 Langfuse,同一调用会被算两遍钱
 * (Langfuse 从 `ai.usage.*`、`gen_ai.usage.*`、`langfuse.observation.usage_details`
 * 都会派生 usage 并计价)。转发前在这里统一剥离;span 的时序、模型名、
 * metadata 不受影响。返回新对象,不修改入参。
 */
export function stripBillingAttributes(
  attrs: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (!attrs || typeof attrs !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (
      key.startsWith("ai.usage.") ||
      key.startsWith("gen_ai.usage.") ||
      key === "langfuse.observation.usage_details" ||
      key === "langfuse.observation.cost_details"
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

// ============================
// LangfuseFilteringProcessor（门面层）
// ============================

/**
 * 创建 Langfuse SpanProcessor 实例。
 * 通过 ILLMTraceBackend 接口获取实际的 processor。
 *
 * @returns SpanProcessor 实例，或 null（如果 Langfuse 未启用）
 */
export function createLangfuseSpanProcessor(): ISpanProcessor | null {
  try {
    return getObservabilityBackend().llmTrace.createSpanProcessor();
  } catch {
    return null;
  }
}

/**
 * 兼容层：LangfuseFilteringProcessor 类。
 * 保持向后兼容，内部委托给 ILLMTraceBackend。
 *
 * 当 ILLMTraceBackend 返回有效 processor 时，委托给它处理；
 * 否则回退到使用传入的 exporter 做过滤 + export（直接转发 LLM span）。
 */
export class LangfuseFilteringProcessor implements ISpanProcessor {
  /** 来自 ILLMTraceBackend 的 processor（仅在无 exporter 时使用） */
  private _processor: ISpanProcessor | null;
  /** 由 otel-sdk-init.ts 传入的真正 exporter（优先级最高） */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _exporter: any;

  constructor(exporter?: unknown) {
    if (exporter) {
      // 当传入了 exporter 时，优先使用 exporter 做实际 export。
      // otel-sdk-init.ts 已经创建了指向 Langfuse OTLP 端点的 HttpTraceExporter，
      // 这里直接使用它，不再委托给 ILLMTraceBackend（其 processor 可能是空壳）。
      this._exporter = exporter;
      this._processor = null;
    } else {
      // 无 exporter 时，尝试从 ILLMTraceBackend 获取 processor
      this._processor = getObservabilityBackend().llmTrace.createSpanProcessor();
      this._exporter = null;
    }
  }

  onStart(span: unknown, parentContext: unknown): void {
    this._processor?.onStart(span, parentContext);
  }

  onEnd(span: unknown): void {
    try {
      const s = span as { name?: string; attributes?: Record<string, unknown> };
      // 统一过滤：只转发 LLM 相关 span + pipeline 任务 span + HTTP 路由 span
      // + skill.extract 根 span（后三者是其子 span 的拓扑父节点，丢弃即悬空）。
      if (
        !s.name ||
        (!isLLMRelatedSpan(s.name) &&
          !TASK_SPAN_NAME_SET.has(s.name) &&
          !ROUTE_SPAN_NAME_SET.has(s.name) &&
          s.name !== SKILL_EXTRACT_SPAN_NAME)
      ) {
        return;
      }

      if (this._exporter) {
        // 在导出前把 Vercel AI SDK 的 metadata 翻译成 Langfuse 原生属性，
        // 这样 Langfuse UI 上的 Trace name / SessionId / UserId / Tags 才生效。
        // 为避免影响 span 后续被其他 processor 使用，这里构造一个浅拷贝 span 对象。
        // 计费归网关:转发前剥离 usage/cost 属性(见 stripBillingAttributes)。
        const enrichedAttrs = stripBillingAttributes(
          stampRequestUser(mapAiTelemetryToLangfuseAttrs(s.attributes)),
        );
        const enrichedSpan =
          enrichedAttrs === s.attributes
            ? span
            : Object.assign(Object.create(Object.getPrototypeOf(span) ?? {}), span, {
                attributes: enrichedAttrs,
              });
        // 使用真正的 exporter 发送到 Langfuse OTLP 端点
        this._exporter.export([enrichedSpan], () => {});
      } else if (this._processor) {
        // 委托给 ILLMTraceBackend 的 processor。计费归属与 exporter 路径同一
        // 决策点:同样剥离 usage/cost 后再转发。
        this._processor.onEnd(
          Object.assign(Object.create(Object.getPrototypeOf(span) ?? {}), span, {
            attributes: stripBillingAttributes(stampRequestUser(s.attributes)),
          }),
        );
      }
    } catch {
      // 静默失败，不影响其他 SpanProcessor
    }
  }

  async forceFlush(): Promise<void> {
    if (this._exporter?.forceFlush) {
      await this._exporter.forceFlush();
    } else if (this._processor) {
      await this._processor.forceFlush();
    }
  }

  async shutdown(): Promise<void> {
    if (this._exporter?.shutdown) {
      await this._exporter.shutdown();
    }
    if (this._processor) {
      await this._processor.shutdown();
    }
  }
}
