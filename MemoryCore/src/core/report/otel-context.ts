/**
 * OTel context helpers。
 *
 * 背景（为什么需要它）：
 *   skill 抽取 worker 的 `runLoop()` 是在某个 HTTP 请求 handler 里被**懒启动**的
 *   （`resolveConversationAdd` → `wireConversationAdd` → `worker.start()`）。
 *   OTel 用 AsyncLocalStorageContextManager 传播上下文——一个**永不退出**的
 *   `runLoop()` 会永久继承"启动那一刻"的 active span（即那次请求的 span），
 *   于是之后每一次 LLM `generateText` 都成了那条请求 trace 的子 span，被
 *   Langfuse 合并成一条（tags 跨多个 agent、sessionId 混乱）。
 *
 *   `runInRootContext` 把 fn 放到 OTel ROOT_CONTEXT 里执行，切断这种寄生，
 *   使 fn 内新建的 span（如 ai.generateText）成为独立 root（各自 traceId）。
 *
 * 防御式加载 @opentelemetry/api：包缺失（开源/精简部署）时降级为直接执行 fn，
 * 语义等价，不报错。加载方式对齐 otel-sdk-init.ts。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _context: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _rootContext: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _trace: any = null;

try {
  const api = await import("@opentelemetry/api");
  _context = api.context;
  _rootContext = api.ROOT_CONTEXT;
  _trace = api.trace;
} catch {
  // @opentelemetry/api 不可用 → 保持 null，runInRootContext 降级为直接执行 fn
}

/**
 * 在 OTel ROOT_CONTEXT 中执行 fn，切断对调用点 active span 的继承。
 *
 * 典型用途：启动永不退出的后台循环时包一层，避免循环把"启动时"的 trace
 * 上下文一直带下去。otel 不可用时直接执行 fn（无 context 隔离，但行为等价）。
 */
export function runInRootContext<T>(fn: () => T): T {
  if (_context && _rootContext) {
    return _context.with(_rootContext, fn) as T;
  }
  return fn();
}

/** W3C traceparent: version-traceid(32hex)-spanid(16hex)-flags(2hex)。 */
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * 最小远端 span 对象。`@opentelemetry/api` 1.9.x 根导出不含 NonRecordingSpan，
 * 而上下文里的远端 span 只被读取 `spanContext()`（父子链接、采样标志、
 * traceparent 重建）。语义对齐 NonRecordingSpan：变更方法全部 no-op、
 * isRecording() 恒 false。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createRemoteSpan(spanContext: any): any {
  const span: any = {
    spanContext: () => spanContext,
    setAttribute: () => span,
    setAttributes: () => span,
    addEvent: () => span,
    addLink: () => span,
    addLinks: () => span,
    setStatus: () => span,
    updateName: () => span,
    end: () => {},
    isRecording: () => false,
    recording: false,
  };
  return span;
}

/**
 * 在给定 W3C traceparent 的 OTel 上下文中执行 fn：解析出的远端 span context
 * 成为 active span，fn 内新建的 span（任务 span、AI SDK span）挂进该 trace，
 * 而不是在 worker 的 ROOT 上下文里自开新 trace。
 *
 * 用于 pipeline worker 恢复入队时序列化的 `_apiTraceparent`（发起请求的
 * trace）——只恢复 HTTP API-request ALS 不够：OTel span 的父子关系读的是
 * OTel 上下文。格式非法（版本非 00、全零 trace/span id）或 otel 不可用时
 * 直接执行 fn，行为与现状一致。
 */
export function runInTraceparentContext<T>(traceparent: string, fn: () => T): T {
  const match = TRACEPARENT_PATTERN.exec(traceparent.trim().toLowerCase());
  if (!_context || !_rootContext || !_trace || !match) return fn();
  const [, version, traceId, spanId, flags] = match;
  if (version !== "00" || /^0+$/.test(traceId) || /^0+$/.test(spanId)) return fn();
  const spanContext = {
    traceId,
    spanId,
    traceFlags: parseInt(flags, 16),
    isRemote: true,
  };
  return _context.with(_trace.setSpan(_rootContext, createRemoteSpan(spanContext)), fn) as T;
}
