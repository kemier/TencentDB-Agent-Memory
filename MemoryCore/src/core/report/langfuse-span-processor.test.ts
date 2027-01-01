import { describe, expect, it } from "vitest";
import { runWithApiRequestContext } from "../../api-trace/api-request-context.js";
import {
  LangfuseFilteringProcessor,
  mapAiTelemetryToLangfuseAttrs,
  stampRequestUser,
} from "./langfuse-span-processor.js";

/**
 * 计费正主是网关(vllm-proxy):它的 span 对每笔上游调用都带服务端真实 usage。
 * MemoryCore 的 ai.* span 若再转发 ai.usage.* / gen_ai.usage.*(Langfuse 对
 * 这两族属性都会派生 usage 并计价),同一调用会被算两遍钱。这里断言转发前
 * 剥离全部 usage/cost 属性,同时保留时序、模型名与普通 metadata。
 */

const USAGE_ATTRS = [
  "ai.usage.inputTokens",
  "ai.usage.outputTokens",
  "ai.usage.totalTokens",
  "ai.usage.cachedInputTokens",
  "ai.usage.reasoningTokens",
  "ai.usage.inputTokenDetails.cacheReadTokens",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "langfuse.observation.usage_details",
  "langfuse.observation.cost_details",
];

function makeSpan(overrides?: Record<string, unknown>) {
  return {
    name: "ai.generateText.doGenerate",
    attributes: {
      "gen_ai.request.model": "qwen3.8-4b-distill-nothink-ctx32k",
      "gen_ai.response.model": "qwen3.8-4b-distill-nothink-ctx32k",
      "ai.model.id": "qwen3.8-4b-distill-nothink-ctx32k",
      ...Object.fromEntries(USAGE_ATTRS.map((k) => [k, 42])),
      ...(overrides ?? {}),
    },
  };
}

describe("LangfuseFilteringProcessor usage stripping", () => {
  it("forwards LLM spans without any usage/cost attributes", () => {
    const exported: Array<{ name?: string; attributes?: Record<string, unknown> }> = [];
    const processor = new LangfuseFilteringProcessor({
      export: (spans: unknown[]) => {
        exported.push(...(spans as typeof exported));
      },
    });

    processor.onEnd(makeSpan());

    expect(exported).toHaveLength(1);
    const attrs = exported[0].attributes ?? {};
    for (const key of USAGE_ATTRS) {
      expect(attrs[key], `usage attr ${key} must not be forwarded`).toBeUndefined();
    }
    // 非计费属性保留:时序拓扑与模型名不受影响。
    expect(attrs["gen_ai.request.model"]).toBe("qwen3.8-4b-distill-nothink-ctx32k");
    expect(attrs["ai.model.id"]).toBe("qwen3.8-4b-distill-nothink-ctx32k");
    expect(attrs["langfuse.observation.model.name"]).toBe("qwen3.8-4b-distill-nothink-ctx32k");
  });

  it("pins Langfuse model name to the requested alias when the backend name differs", () => {
    const exported: Array<{ name?: string; attributes?: Record<string, unknown> }> = [];
    const processor = new LangfuseFilteringProcessor({
      export: (spans: unknown[]) => {
        exported.push(...(spans as typeof exported));
      },
    });

    processor.onEnd(makeSpan({
      "gen_ai.request.model": "qwen38-4b-nothink",
      "gen_ai.response.model": "qwen3.8-4b-distill-nothink-ctx32k",
      "ai.model.id": "qwen38-4b-nothink",
    }));

    expect(exported).toHaveLength(1);
    const attrs = exported[0].attributes ?? {};
    expect(attrs["langfuse.observation.model.name"]).toBe("qwen38-4b-nothink");
    expect(attrs["gen_ai.request.model"]).toBe("qwen38-4b-nothink");
    expect(attrs["gen_ai.response.model"]).toBe("qwen3.8-4b-distill-nothink-ctx32k");
  });

  it("does not override an explicit Langfuse model name", () => {
    const mapped = mapAiTelemetryToLangfuseAttrs({
      "gen_ai.request.model": "qwen38-4b-nothink",
      "langfuse.observation.model.name": "already-set",
    });
    expect(mapped["langfuse.observation.model.name"]).toBe("already-set");
  });

  it("still filters non-LLM spans and never mutates the input span", () => {
    const exported: unknown[] = [];
    const processor = new LangfuseFilteringProcessor({
      export: (spans: unknown[]) => exported.push(...spans),
    });

    const span = makeSpan();
    processor.onEnd({ name: "core.queue.task", attributes: { "ai.usage.inputTokens": 1 } });
    expect(exported).toHaveLength(0);

    processor.onEnd(span);
    expect((span.attributes as Record<string, unknown>)["ai.usage.inputTokens"]).toBe(42);
  });

  /**
   * Pipeline task spans (core.l1.extraction & co) are the PARENT of the LLM
   * spans their task produces. Dropping them while forwarding the children
   * leaves dangling parent ids in Langfuse (observed 2026-12-11: extraction
   * trace root missing). Task spans are therefore passed through; other
   * internal spans (queue/http/gateway) stay filtered.
   */
  it("forwards pipeline task spans but keeps other internal spans filtered", () => {
    const exported: Array<{ name?: string }> = [];
    const processor = new LangfuseFilteringProcessor({
      export: (spans: unknown[]) => exported.push(...(spans as typeof exported)),
    });

    processor.onEnd({ name: "core.l1.extraction", attributes: { session_id: "s1" } });
    expect(exported.map((s) => s.name)).toEqual(["core.l1.extraction"]);

    processor.onEnd({ name: "core.queue.task", attributes: {} });
    processor.onEnd({ name: "http.server.request", attributes: {} });
    expect(exported).toHaveLength(1);
  });

  /**
   * HTTP route SERVER spans (core.recall & co, otlp-backend ROUTE_SPAN_NAMES)
   * are the trace-topology parent of the gen_ai.* spans their request emits
   * (e.g. recall → gen_ai.embeddings). Dropping them leaves dangling parent
   * ids in Langfuse (observed 2026-12-11: embeddings parent missing). They
   * are request-scoped (one per API call, /health skipped), so passing them
   * through does not reintroduce the internal-span traffic the filter exists
   * to suppress.
   */
  it("forwards HTTP route spans but keeps other engineering spans filtered", () => {
    const exported: Array<{ name?: string }> = [];
    const processor = new LangfuseFilteringProcessor({
      export: (spans: unknown[]) => exported.push(...(spans as typeof exported)),
    });

    for (const name of [
      "core.recall",
      "core.search.memories",
      "core.capture",
      "core.request",
    ]) {
      processor.onEnd({ name, attributes: { "http.method": "POST" } });
    }
    expect(exported.map((s) => s.name)).toEqual([
      "core.recall",
      "core.search.memories",
      "core.capture",
      "core.request",
    ]);

    processor.onEnd({ name: "core.store.index", attributes: {} });
    processor.onEnd({ name: "gateway.internal", attributes: {} });
    expect(exported).toHaveLength(4);
  });

  it("forwards the skill.extract root span that lists extracted skills", () => {
    const exported: Array<{ name?: string; attributes?: Record<string, unknown> }> = [];
    const processor = new LangfuseFilteringProcessor({
      export: (spans: unknown[]) => exported.push(...(spans as typeof exported)),
    });

    processor.onEnd({
      name: "skill.extract",
      attributes: {
        "langfuse.observation.output": JSON.stringify({ skills: [{ name: "demo-skill" }] }),
      },
    });
    processor.onEnd({ name: "core.store.index", attributes: {} });

    expect(exported.map((span) => span.name)).toEqual(["skill.extract"]);
    expect(exported[0].attributes?.["langfuse.observation.output"]).toContain("demo-skill");
  });
});

describe("stampRequestUser", () => {
  it("copies the inbound Langfuse user onto spans that have none", () => {
    const stamped = runWithApiRequestContext(
      { requestId: "r1", route: "/v3/atomic/search", module: "memory", langfuseUserId: "zaedinzeng" },
      () => stampRequestUser({ "gen_ai.request.model": "qwen" }),
    );
    expect(stamped["langfuse.user.id"]).toBe("zaedinzeng");
  });

  it("does not overwrite a span that already has a user", () => {
    const stamped = runWithApiRequestContext(
      { requestId: "r1", route: "/v3/atomic/search", module: "memory", langfuseUserId: "zaedinzeng" },
      () => stampRequestUser({ "langfuse.user.id": "moving-household" }),
    );
    expect(stamped["langfuse.user.id"]).toBe("moving-household");
  });
});