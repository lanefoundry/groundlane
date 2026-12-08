import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per tool-call context, established once by McpRegistry around every tool
 * handler, so shared helpers (e.g. toolError's error log) can measure latency
 * without each of the ~90 call sites threading a start time through.
 */
interface ToolCallContext {
  readonly startedAt: number;
}

const storage = new AsyncLocalStorage<ToolCallContext>();

export function runInToolCall<T>(operation: () => T): T {
  return storage.run({ startedAt: performance.now() }, operation);
}

/** Milliseconds since the current tool call started, or undefined outside one. */
export function elapsedInToolCall(): number | undefined {
  const context = storage.getStore();
  return context === undefined ? undefined : Math.round(performance.now() - context.startedAt);
}
