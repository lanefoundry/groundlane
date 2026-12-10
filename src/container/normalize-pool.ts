import { Worker } from "node:worker_threads";
import type { ExtractMode, FetchFormat, NormalizedDocument, RawDocument } from "../core/contracts.js";
import { GroundlaneError, type ErrorCode, type HintValue } from "../core/errors.js";
import type { DocumentNormalizer } from "../core/fetch-pipeline.js";
import { normalizeDocument } from "../core/normalize-document.js";

/**
 * Bodies below this size are converted inline: their conversion takes a few
 * milliseconds, less than a round trip to a worker would add.
 */
export const DEFAULT_OFFLOAD_MIN_BYTES = 64 * 1024;

export interface NormalizeTaskMessage {
  id: number;
  raw: RawDocument;
  format: FetchFormat;
  maxChars: number;
  selector?: string;
  extract?: ExtractMode;
}

export type NormalizeTaskReply =
  | { id: number; ok: true; value: NormalizedDocument }
  | { id: number; ok: false; error: { message: string; code?: ErrorCode; stage?: string; retryable?: boolean; hint?: HintValue } };

interface Task {
  message: NormalizeTaskMessage;
  resolve: (value: NormalizedDocument) => void;
  reject: (error: unknown) => void;
}

interface Slot {
  worker: Worker;
  task: Task | undefined;
}

export interface NormalizeWorkerPoolOptions {
  /** Upper bound on worker threads; each holds its own parsed DOM, so memory scales with it. */
  size: number;
  minBytes?: number;
  workerUrl?: URL;
}

function defaultWorkerUrl(): URL {
  // Source runs (tsx dev, tests) load the .ts entry; the tsup bundle emits normalize-worker.js next to server.js.
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return new URL(`./normalize-worker${extension}`, import.meta.url);
}

function replyError(error: Extract<NormalizeTaskReply, { ok: false }>["error"]): Error {
  if (error.code !== undefined && error.stage !== undefined) {
    return new GroundlaneError(error.code, error.stage, error.message, error.retryable ?? false, undefined, error.hint);
  }
  return new Error(error.message);
}

/**
 * Runs normalizeDocument (HTML parse, Reader extraction, Markdown conversion) for
 * large bodies on worker threads. A 1 MB page takes over a second of synchronous
 * CPU, which would otherwise stall every concurrent request on the event loop.
 * Output is the same function's return value, structured-cloned back.
 */
export class NormalizeWorkerPool {
  private readonly size: number;
  private readonly minBytes: number;
  private readonly workerUrl: URL;
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private nextId = 1;
  private closed = false;

  constructor(options: NormalizeWorkerPoolOptions) {
    if (!Number.isInteger(options.size) || options.size < 1) throw new RangeError("NormalizeWorkerPool size must be a positive integer");
    this.size = options.size;
    this.minBytes = options.minBytes ?? DEFAULT_OFFLOAD_MIN_BYTES;
    this.workerUrl = options.workerUrl ?? defaultWorkerUrl();
  }

  readonly normalize: DocumentNormalizer = (raw, format, maxChars, selector, extract) => {
    if (this.closed || raw.body.byteLength < this.minBytes) {
      return Promise.resolve().then(() => normalizeDocument(raw, format, maxChars, selector, extract));
    }
    return new Promise<NormalizedDocument>((resolve, reject) => {
      const message: NormalizeTaskMessage = {
        id: this.nextId++,
        // Copy so the caller keeps its body (fallback checks decode it) and only the view's bytes are sent.
        raw: { ...raw, body: raw.body.slice() },
        format,
        maxChars,
        ...(selector === undefined ? {} : { selector }),
        ...(extract === undefined ? {} : { extract }),
      };
      this.queue.push({ message, resolve, reject });
      this.dispatch();
    });
  };

  async close(): Promise<void> {
    this.closed = true;
    const error = new GroundlaneError("CANCELLED", "normalize", "Document conversion stopped because the server is shutting down");
    for (const task of this.queue.splice(0)) task.reject(error);
    const slots = this.slots.splice(0);
    for (const slot of slots) slot.task?.reject(error);
    await Promise.all(slots.map((slot) => slot.worker.terminate()));
  }

  private dispatch(): void {
    while (this.queue.length > 0) {
      let slot = this.slots.find((candidate) => candidate.task === undefined);
      if (slot === undefined) {
        if (this.slots.length >= this.size) return;
        slot = this.spawn();
      }
      const task = this.queue.shift();
      if (task === undefined) return;
      slot.task = task;
      slot.worker.ref();
      const { buffer } = task.message.raw.body;
      slot.worker.postMessage(task.message, buffer instanceof ArrayBuffer ? [buffer] : []);
    }
  }

  private spawn(): Slot {
    const worker = new Worker(this.workerUrl);
    const slot: Slot = { worker, task: undefined };
    worker.unref();
    worker.on("message", (reply: NormalizeTaskReply) => {
      const task = slot.task;
      if (task === undefined || task.message.id !== reply.id) return;
      slot.task = undefined;
      worker.unref();
      if (reply.ok) task.resolve(reply.value);
      else task.reject(replyError(reply.error));
      this.dispatch();
    });
    const fail = (cause: unknown): void => {
      const index = this.slots.indexOf(slot);
      if (index === -1) return;
      this.slots.splice(index, 1);
      const task = slot.task;
      slot.task = undefined;
      task?.reject(new GroundlaneError("UPSTREAM_ERROR", "normalize", "Document conversion worker failed", true, { cause }));
      void worker.terminate();
      if (!this.closed) this.dispatch();
    };
    worker.on("error", fail);
    worker.on("exit", (code) => fail(new Error(`normalize worker exited with code ${code}`)));
    this.slots.push(slot);
    return slot;
  }
}
