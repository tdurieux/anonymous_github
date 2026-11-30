import { Worker } from "worker_threads";
import { existsSync } from "fs";
import { join } from "path";
import { AsyncResource } from "async_hooks";
import config from "../config";
import AnonymousError from "./AnonymousError";
import { startStage } from "./request-monitoring";

/**
 * The anonymize form previews on every edit. Running it on the API's main
 * thread let one slow term (a backtracking regex on a long README) block every
 * request for its full deadline, once per keystroke. Previews now run on their
 * own workers, at most one per user: a newer preview replaces the older one.
 */
export type PreviewOptions = {
  image?: boolean; link?: boolean; terms?: string[];
  repoName?: string; branchName?: string; repoId?: string;
};

const MAX_WORKERS = Math.min(2, Math.max(1, Number(process.env.PREVIEW_WORKERS) || 1));
const MAX_WAITING = 8;
export const PREVIEW_DEADLINE_MS = Math.max(500, Number(process.env.PREVIEW_DEADLINE_MS) || 3000);

type Job = {
  id: number; owner: string; contents: string[]; options: PreviewOptions;
  resolve: (outputs: string[]) => void; reject: (error: Error) => void;
  waitingDone: ReturnType<typeof startStage>; transformDone: () => ReturnType<typeof startStage>;
  cancel?: (code: string) => void;
};

let nextId = 1;
let running = 0;
const waiting: Job[] = [];
const idle: Worker[] = [];
const byOwner = new Map<string, Job>();
const ready = new WeakSet<Worker>();

function previewError(code: string): AnonymousError {
  switch (code) {
    case "anonymization_deadline_exceeded": return new AnonymousError("anonymization_timeout", { httpStatus: 422 });
    case "preview_superseded": return new AnonymousError("preview_superseded", { httpStatus: 409 });
    case "preview_cancelled": return new AnonymousError("preview_superseded", { httpStatus: 409 });
    case "preview_busy": return new AnonymousError("preview_busy", { httpStatus: 429 });
    default: return new AnonymousError("anonymization_worker_failed", { httpStatus: 500 });
  }
}

function spawn(): Worker {
  const compiled = join(__dirname, "anonymization-preview.worker.js");
  return new Worker(existsSync(compiled) ? compiled : join(__dirname, "anonymization-preview.worker.ts"), {
    execArgv: existsSync(compiled) ? [] : ["-r", require.resolve("ts-node/register/transpile-only")],
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
}

/**
 * Anonymize preview snippets for `owner` (the signed-in user). Rejects with a
 * coded AnonymousError; `signal` aborts when the client goes away.
 */
export function anonymizePreview(owner: string, contents: string[], options: PreviewOptions,
  signal?: AbortSignal): Promise<string[]> {
  // A newer edit makes the older preview useless: stop it, even mid-regex.
  byOwner.get(owner)?.cancel?.("preview_superseded");
  if (waiting.length >= MAX_WAITING) return Promise.reject(previewError("preview_busy"));
  return new Promise((resolve, reject) => {
    const job: Job = {
      id: nextId++, owner, contents, options, resolve, reject,
      waitingDone: startStage("worker_wait"),
      transformDone: AsyncResource.bind(() => startStage("anonymize")),
    };
    byOwner.set(owner, job);
    const forget = () => { if (byOwner.get(owner) === job) byOwner.delete(owner); };
    job.cancel = code => {
      const index = waiting.indexOf(job);
      if (index < 0) return;
      waiting.splice(index, 1);
      job.waitingDone(true);
      forget();
      reject(previewError(code));
    };
    const onAbort = () => job.cancel?.("preview_cancelled");
    if (signal?.aborted) { job.waitingDone(true); forget(); return reject(previewError("preview_cancelled")); }
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (fn: () => void) => { signal?.removeEventListener("abort", onAbort); forget(); fn(); };
    job.resolve = outputs => settle(() => resolve(outputs));
    job.reject = error => settle(() => reject(error));
    waiting.push(job);
    pump();
  });
}

function pump() {
  while (waiting.length && running < MAX_WORKERS) {
    const job = waiting.shift()!;
    job.waitingDone();
    const transformDone = job.transformDone();
    running++;
    let worker: Worker;
    try { worker = idle.pop() || spawn(); }
    catch { running--; transformDone(true); job.reject(previewError("anonymization_worker_failed")); continue; }
    worker.ref();
    let finished = false;
    const finish = (error?: string, outputs?: string[]) => {
      if (finished) return;
      finished = true;
      transformDone(!!error);
      clearTimeout(deadline);
      worker.removeListener("message", onMessage);
      worker.removeListener("error", onError);
      worker.removeListener("exit", onExit);
      job.cancel = undefined;
      const release = () => { running--; pump(); };
      // A worker stopped mid-regex cannot be reused.
      if (error) void worker.terminate().then(release, release);
      else { idle.push(worker); worker.unref(); release(); }
      if (error) job.reject(previewError(error)); else job.resolve(outputs!);
    };
    const onMessage = (result: { id?: number; ready?: boolean; outputs?: string[]; error?: string }) => {
      if (result.ready) { ready.add(worker); return start(); }
      if (result.id === job.id) finish(result.error, result.outputs);
    };
    const onError = () => finish("anonymization_worker_failed");
    const onExit = () => finish("anonymization_worker_exited");
    // Terminating the worker is the only way to stop a regex that never yields.
    let deadline: NodeJS.Timeout | undefined;
    const start = () => {
      if (finished || deadline) return;
      deadline = setTimeout(() => finish("anonymization_deadline_exceeded"), PREVIEW_DEADLINE_MS);
      worker.postMessage({ id: job.id, contents: job.contents, options: job.options,
        context: { mask: config.ANONYMIZATION_MASK, hostname: config.APP_HOSTNAME } });
    };
    job.cancel = code => finish(code);
    worker.on("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    if (ready.has(worker)) start();
  }
}

export function getPreviewPoolStats() {
  return { running, waiting: waiting.length, idle: idle.length, maxWorkers: MAX_WORKERS, maxWaiting: MAX_WAITING };
}
