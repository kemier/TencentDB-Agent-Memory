import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";

/**
 * 调度器发起的任务（L2/L3 定时器等）没有入站 traceparent：任务 span 是自己
 * trace 的根。Langfuse 对无 trace 名的 trace 在 UI 上渲染为 "undefined"，
 * 所以根任务 span 必须携带 langfuse.trace.name。带 traceparent 的任务挂在
 * 发起方的 trace 里（trace 名归发起方根 span），任务 span 不得再写。
 */

const captured: Array<{ name: string; attrs: Record<string, unknown> }> = [];

const fakeBackend = {
  trace: {
    start: () => ({
      setAttributes() {},
      setStatus() {},
      recordException() {},
      end() {},
    }),
  },
  traceMiddleware: {
    withSpan: async (
      name: string,
      attrs: Record<string, unknown>,
      fn: (span: unknown) => Promise<void>,
    ) => {
      captured.push({ name, attrs });
      await fn({ setStatus() {}, recordException() {} });
    },
  },
};

vi.mock("./factory.js", () => ({
  getObservabilityBackend: () => fakeBackend,
}));

const { TracedTaskExecutor } = await import("./traced-task-executor.js");

function makeTask(): import("../state/types.js").TaskPayload {
  return {
    id: "t-1",
    type: "L2",
    instanceId: "i-1",
    sessionId: "s-1",
    priority: 1,
    createdAt: Date.now(),
  };
}

// 生产路径由 otel-sdk-init 注册 ALS context manager;测试必须同样注册,
// 否则 context.with 在 noop manager 下不传播,root 判定测不到真实行为。
beforeAll(() => {
  const cm = new AsyncLocalStorageContextManager();
  cm.enable();
  context.setGlobalContextManager(cm);
});

const executor = new TracedTaskExecutor({
  executeL1: async () => {},
  executeL2: async () => {},
  executeL3: async () => {},
} as never);

afterEach(() => {
  captured.length = 0;
});

describe("TracedTaskExecutor trace naming", () => {
  it("names the trace when the task span roots its own trace", async () => {
    // Root context: no active span → the task span opens a new trace.
    await executor.executeL2(makeTask());
    const [span] = captured;
    expect(span.name).toBe("core.l2.extraction");
    expect(span.attrs["langfuse.trace.name"]).toBe("core.l2.extraction");
  });

  it("does not name the trace when the task joins an incoming trace", async () => {
    const provider = new BasicTracerProvider();
    const parent = provider.getTracer("test").startSpan("incoming");
    await context.with(trace.setSpan(context.active(), parent), async () => {
      await executor.executeL2(makeTask());
    });
    parent.end();
    const [span] = captured;
    expect(span).toBeDefined();
    expect(span.attrs["langfuse.trace.name"]).toBeUndefined();
  });
});