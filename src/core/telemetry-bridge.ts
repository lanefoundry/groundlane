/**
 * Telemetry bridge between the Node container and the Worker.
 *
 * A Cloudflare Container has no bindings, so it cannot call
 * AnalyticsEngineDataset.writeDataPoint itself. It POSTs each data point to
 * TELEMETRY_BRIDGE_HOST instead; the Worker's outbound handler for that host
 * (only reachable from the container) validates the point and writes it to the
 * dataset binding. Recording is best-effort and never affects a tool result.
 */
import { z } from "zod";

import type { AnalyticsEngineWriter } from "./error-log.js";

export const TELEMETRY_BRIDGE_HOST = "groundlane-telemetry.internal";
export const TELEMETRY_BRIDGE_PATH = "/v1/points";

/** Datasets the bridge may write to; each maps to one Worker binding. */
export const TELEMETRY_DATASETS = ["error", "usage"] as const;
export type TelemetryDataset = (typeof TELEMETRY_DATASETS)[number];

const MAX_BLOB_CHARS = 256;

/** Mirrors Analytics Engine limits (20 blobs, 20 doubles, one index ≤ 96 bytes), with short blobs. */
export const telemetryPointSchema = z.object({
  dataset: z.enum(TELEMETRY_DATASETS),
  blobs: z.array(z.string().max(MAX_BLOB_CHARS)).max(20).default([]),
  doubles: z.array(z.number().finite()).max(20).default([]),
  indexes: z.array(z.string().refine((value) => new TextEncoder().encode(value).byteLength <= 96)).max(1).default([]),
}).strict();

export type TelemetryPoint = z.infer<typeof telemetryPointSchema>;

const BRIDGE_TIMEOUT_MS = 2_000;

/**
 * AnalyticsEngineWriter that forwards points to the Worker. writeDataPoint is
 * fire-and-forget like the real binding: failures are swallowed.
 */
export class BridgeAnalyticsWriter implements AnalyticsEngineWriter {
  constructor(
    private readonly dataset: TelemetryDataset,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  writeDataPoint(event: { blobs?: readonly string[]; doubles?: readonly number[]; indexes?: readonly string[] } = {}): void {
    const body: TelemetryPoint = {
      dataset: this.dataset,
      blobs: (event.blobs ?? []).map((blob) => blob.slice(0, MAX_BLOB_CHARS)),
      doubles: [...(event.doubles ?? [])],
      indexes: [...(event.indexes ?? [])],
    };
    void this.fetchImpl(`http://${TELEMETRY_BRIDGE_HOST}${TELEMETRY_BRIDGE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
    }).then((response) => response.body?.cancel()).catch(() => undefined);
  }
}
