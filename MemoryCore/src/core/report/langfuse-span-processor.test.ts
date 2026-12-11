import { describe, expect, it } from "vitest";
import { LangfuseFilteringProcessor } from "./langfuse-span-processor.js";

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
});