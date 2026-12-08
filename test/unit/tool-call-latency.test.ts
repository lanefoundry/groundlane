import assert from "node:assert/strict";
import test from "node:test";

import { GroundlaneError } from "../../src/core/errors.js";
import type { PersistedErrorEvent } from "../../src/core/error-log.js";
import { elapsedInToolCall } from "../../src/core/tool-call-context.js";
import { McpRegistry } from "../../src/mcp/registry.js";
import { setErrorLogSink, toolError } from "../../src/tools/common.js";

type Handler = (input: unknown, ctx: unknown) => Promise<unknown>;

void test("errors recorded inside a registered tool carry the call's latency", async () => {
  const events: PersistedErrorEvent[] = [];
  setErrorLogSink({ record: (event) => { events.push(event); } });
  try {
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: unknown, handler: Handler) { handlers.set(name, handler); },
    };
    const registry = new McpRegistry().add({
      name: "slow",
      register(target) {
        target.registerTool("slow_tool", { description: "test" }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return toolError(new GroundlaneError("UPSTREAM_ERROR", "connect", "boom"), { tool: "slow_tool" });
        });
      },
    });
    await registry.registerAll(server as never);
    await handlers.get("slow_tool")!({}, {});
    assert.equal(events.length, 1);
    assert.ok(events[0]!.latencyMs >= 25, `latency was ${events[0]!.latencyMs}`);

    // An explicit latency still wins, and outside a tool call it stays 0.
    toolError(new GroundlaneError("UPSTREAM_ERROR", "connect", "x"), { tool: "t", latencyMs: 7 });
    toolError(new GroundlaneError("UPSTREAM_ERROR", "connect", "y"), { tool: "t" });
    assert.deepEqual(events.slice(1).map((event) => event.latencyMs), [7, 0]);
    assert.equal(elapsedInToolCall(), undefined);
  } finally {
    setErrorLogSink(undefined);
  }
});
