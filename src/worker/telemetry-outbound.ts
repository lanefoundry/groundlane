import type { OutboundHandlerContext } from "@cloudflare/containers";

import { TELEMETRY_BRIDGE_PATH, telemetryPointSchema, type TelemetryDataset } from "../core/telemetry-bridge.js";

export interface TelemetryOutboundEnv {
  readonly ERROR_LOG?: AnalyticsEngineDataset;
  readonly USAGE_LOG?: AnalyticsEngineDataset;
}

const GROUNDLANE_CONTAINER_CLASS = "GroundlaneContainer";
const MAX_BODY_BYTES = 16 * 1024;

/**
 * Writes container telemetry points to Analytics Engine. The host is only
 * reachable from the container's egress, and the platform supplies the caller's
 * class, so no signature is needed; payloads are still validated and bounded
 * because a point costs a write.
 */
export async function handleTelemetryOutbound(
  request: Request,
  env: TelemetryOutboundEnv,
  context: OutboundHandlerContext,
): Promise<Response> {
  const reply = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });
  if (context.className !== GROUNDLANE_CONTAINER_CLASS || context.containerId.length === 0) return reply(403);
  if (request.method !== "POST" || new URL(request.url).pathname !== TELEMETRY_BRIDGE_PATH) return reply(404);
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return reply(413);
  let text: string;
  try {
    text = await request.text();
  } catch {
    return reply(400);
  }
  if (text.length > MAX_BODY_BYTES) return reply(413);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return reply(400);
  }
  const parsed = telemetryPointSchema.safeParse(json);
  if (!parsed.success) return reply(400);
  const dataset = datasetFor(env, parsed.data.dataset);
  // No binding: accept and drop, so containers need not know the Worker's configuration.
  if (dataset === undefined) return reply(204);
  try {
    dataset.writeDataPoint({ blobs: parsed.data.blobs, doubles: parsed.data.doubles, indexes: parsed.data.indexes });
  } catch {
    return reply(503);
  }
  return reply(204);
}

function datasetFor(env: TelemetryOutboundEnv, dataset: TelemetryDataset): AnalyticsEngineDataset | undefined {
  return dataset === "error" ? env.ERROR_LOG : env.USAGE_LOG;
}
