import { beforeAll, describe, expect, it } from "vitest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { runInTraceparentContext } from "./otel-context.js";

/**
 * The pipeline worker restores an enqueued task's `_apiTraceparent` so the
 * task's spans join the triggering trace. Restoring only the HTTP API-request
 * ALS is not enough: OTel spans (task span, AI SDK spans) are parented from
 * the OTel context, which the worker loop holds at ROOT. These tests pin the
 * OTel-side restore mechanics.
 */

const VALID = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

describe("runInTraceparentContext", () => {
  it("makes the parsed remote span context active inside fn", () => {
    let seen: { traceId?: string; spanId?: string; isRemote?: boolean } | undefined;
    const result = runInTraceparentContext(VALID, () => {
      const sc = trace.getSpan(context.active())?.spanContext() as
        | { traceId?: string; spanId?: string; isRemote?: boolean }
        | undefined;
      seen = { traceId: sc?.traceId, spanId: sc?.spanId, isRemote: sc?.isRemote };
      return 42;
    });
    expect(result).toBe(42);
    expect(seen?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(seen?.spanId).toBe("00f067aa0ba902b7");
    expect(seen?.isRemote).toBe(true);
  });

  it("leaves the context untouched for invalid traceparents", () => {
    const invalid = [
      "",
      "garbage",
      "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
      "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
      "00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01",
    ];
    for (const bad of invalid) {
      let sawSpan = true;
      runInTraceparentContext(bad, () => {
        sawSpan = trace.getSpan(context.active()) !== undefined;
      });
      expect(sawSpan, `invalid traceparent must not activate a span: ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it("restores the previous context after fn returns", () => {
    runInTraceparentContext(VALID, () => {});
    expect(trace.getSpan(context.active())).toBeUndefined();
  });
});