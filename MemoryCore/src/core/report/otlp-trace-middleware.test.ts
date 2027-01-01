import { beforeAll, describe, expect, it } from "vitest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { IncomingMessage, ServerResponse } from "node:http";

import { OtlpObservabilityBackend, OtlpTraceMiddleware } from "./otlp-backend.js";

/**
 * 路由 span 是请求内子 span 的拓扑父节点。happyier 客户端会在会话级调用上
 * 发送 x-session-id(与 proxy inbound 同一约定),中间件必须把它盖成
 * langfuse.session.id,MemoryCore 的 span 才能在 Langfuse 里像客户端
 * tool span 一样归因到会话。
 */

const exporter = new InMemorySpanExporter();

function fakeReq(headers: Record<string, string>): IncomingMessage {
  return {
    url: "/v3/conversation/add",
    method: "POST",
    headers: { host: "localhost:8420", ...headers },
  } as unknown as IncomingMessage;
}

function fakeRes(): ServerResponse {
  return { statusCode: 200, setHeader: () => {} } as unknown as ServerResponse;
}

beforeAll(async () => {
  // 生产路径由 otel-sdk-init 注册 ALS manager;测试必须同样注册,
  // 否则 context.with 在 noop manager 下不传播。
  const cm = new AsyncLocalStorageContextManager();
  cm.enable();
  context.setGlobalContextManager(cm);
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);
  // langfuse-only 模式:initialize 只加载 @opentelemetry/api 运行时,不需要真实端点。
  await new OtlpObservabilityBackend().initialize({ type: "internal", langfuse: { enabled: true } });
});

describe("OtlpTraceMiddleware session attribution", () => {
  it("stamps langfuse.session.id from the x-session-id header", async () => {
    const middleware = new OtlpTraceMiddleware();
    await middleware.wrapWithTrace(fakeReq({ "x-session-id": "sess-42" }), fakeRes(), async () => {});
    const span = exporter.getFinishedSpans().find((s) => s.name === "core.request");
    expect(span).toBeDefined();
    expect(span!.attributes["langfuse.session.id"]).toBe("sess-42");
  });

  it("omits langfuse.session.id when the header is absent", async () => {
    const middleware = new OtlpTraceMiddleware();
    await middleware.wrapWithTrace(fakeReq({}), fakeRes(), async () => {});
    const span = exporter.getFinishedSpans().at(-1);
    expect(span).toBeDefined();
    expect(span!.attributes["langfuse.session.id"]).toBeUndefined();
  });

  it("stamps langfuse.user.id from the x-user-id header", async () => {
    const middleware = new OtlpTraceMiddleware();
    await middleware.wrapWithTrace(fakeReq({ "x-user-id": "zaedinzeng" }), fakeRes(), async () => {});
    const span = exporter.getFinishedSpans().at(-1);
    expect(span).toBeDefined();
    expect(span!.attributes["langfuse.user.id"]).toBe("zaedinzeng");
  });

  it("omits langfuse.user.id when the header is absent", async () => {
    const middleware = new OtlpTraceMiddleware();
    await middleware.wrapWithTrace(fakeReq({}), fakeRes(), async () => {});
    const span = exporter.getFinishedSpans().at(-1);
    expect(span).toBeDefined();
    expect(span!.attributes["langfuse.user.id"]).toBeUndefined();
  });
});