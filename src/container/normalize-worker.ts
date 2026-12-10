import { parentPort } from "node:worker_threads";
import { GroundlaneError } from "../core/errors.js";
import { normalizeDocument } from "../core/normalize-document.js";
import type { NormalizeTaskMessage, NormalizeTaskReply } from "./normalize-pool.js";

// Worker-thread entry for NormalizeWorkerPool: runs the same normalizeDocument
// so the Reader and Markdown conversion of a large page cannot block the main event loop.
const port = parentPort;
if (port === null) throw new Error("normalize-worker must run as a worker thread");

port.on("message", (message: NormalizeTaskMessage) => {
  let reply: NormalizeTaskReply;
  try {
    const value = normalizeDocument(message.raw, message.format, message.maxChars, message.selector, message.extract);
    reply = { id: message.id, ok: true, value };
  } catch (error) {
    reply = {
      id: message.id,
      ok: false,
      error: error instanceof GroundlaneError
        ? { message: error.message, code: error.code, stage: error.stage, retryable: error.retryable, ...(error.hint === undefined ? {} : { hint: error.hint }) }
        : { message: error instanceof Error ? error.message : String(error) },
    };
  }
  port.postMessage(reply);
});
