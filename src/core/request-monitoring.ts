import { responseEvidence, expectedResponseBytes } from "./request-evidence";
import { requestReproduction } from "./log-reproduction";
import { LogContext, logContext, validTraceId } from "./log-context";
import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import { performance } from "perf_hooks";
import { RequestHandler } from "express";
import { createLogger } from "./logger";

export const LATENCY_BUCKETS = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
export type Service = "api" | "streamer";
export type Stage = "transfer" | "database" | "repository" | "credential_resolution" | "upstream" | "cache_lookup" | "cache_fill" | "worker_wait" | "anonymize" | "streamer_headers";
export interface Metric {
  metric: string; route: string; method: string; count: number; sumMs: number;
  bytes: number; aborted: number; errors: number; slow: number; buckets: number[];
}
const logger = createLogger("requests");
interface Trace { id: string; hopId: string; service: Service; traffic?: string; timing: RequestTiming }
const context = new AsyncLocalStorage<Trace>();

/** Constant storage: integrate active spans instead of retaining a per-call timeline. */
export class RequestTiming {
  stages: Partial<Record<Stage, number>> = {};
  counts: Partial<Record<Stage, number>> = {};
  open: Partial<Record<Stage, number>> = {};
  private last: number;
  private covered = 0;
  private concurrent = 0;
  private ended = false;
  constructor(private started = performance.now(), private now = () => performance.now()) { this.last = started; }
  private advance(at: number) {
    const elapsed = Math.max(0, at - this.last);
    let active = 0;
    for (const stage of Object.keys(this.open) as Stage[]) {
      const count = this.open[stage] || 0;
      this.stages[stage] = (this.stages[stage] || 0) + elapsed * count;
      active += count;
    }
    if (active) this.covered += elapsed;
    this.concurrent += elapsed * Math.max(0, active - 1);
    this.last = at;
  }
  start(stage: Stage) {
    if (this.ended) return () => undefined;
    this.advance(this.now());
    this.counts[stage] = (this.counts[stage] || 0) + 1;
    this.open[stage] = (this.open[stage] || 0) + 1;
    let done = false;
    return () => {
      if (done || this.ended) return;
      done = true; this.advance(this.now()); this.open[stage]!--;
    };
  }
  finish(at = this.now()) {
    if (!this.ended) { this.advance(at); this.ended = true; }
    return { stages: { ...this.stages }, stageCounts: { ...this.counts }, stageOpen: { ...this.open },
      measuredMs: this.covered, unattributedMs: Math.max(0, this.last - this.started - this.covered), overlapMs: this.concurrent };
  }
}

const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const staticRoutes = new Set([
  "/", "/dashboard", "/anonymize", "/healthcheck", "/api/healthcheck", "/api/stat", "/api/stat/history",
  "/api/options", "/api/message", "/api/user", "/api/user/quota", "/api/user/dashboard", "/api/repo",
  "/api/anonymize-preview", "/api/admin/overview", "/api/admin/performance", "/api/admin/errors",
  "/api/admin/errors/stats", "/api/admin/queues", "/api/admin/queues/metrics", "/github/app/webhook",
  "/api/billing", "/api/billing/draft", "/api/billing/checkout", "/api/billing/portal", "/api/billing/overdue", "/api/billing/refresh",
  "/api/billing/webhook", "/api/conferences/plans", "/profile",
]);

/** Fixed labels: never use repository IDs, file names or query strings as metric keys. */
export function requestRoute(url: string, service: Service, method = "GET"): string {
  const path = url.split("?", 1)[0].replace(/\/+$/, "") || "/";
  if (service === "streamer") return ["/api/download", "/api", "/healthcheck"].includes(path) ? path : "other";
  if (staticRoutes.has(path)) return path;
  if (/^\/api\/repo\//.test(path)) {
    if (["GET", "HEAD"].includes(method)) {
      const source = path.match(/^\/api\/repo\/[^/]+\/[^/]+\/(readme|branches|tree|file)$/);
      if (source && !/^\/api\/repo\/[^/]+\/file\//.test(path)) return `/api/repo/:owner/:repo/${source[1]}`;
      if (/^\/api\/repo\/[^/]+\/[^/]+$/.test(path) && !/\/(file|files|zip|options)$/.test(path)) return "/api/repo/:owner/:repo";
    }
    const match = path.match(/^\/api\/repo\/[^/]+\/(file|files|zip|options|refresh|coauthors|extend)(?:\/|$)/);
    if (match) {
      const subroute = match[1] === "files" && /\/(counts|search)$/.exec(path);
      return `/api/repo/:repoId/${match[1]}${match[1] === "file" ? "/:path" : subroute ? `/${subroute[1]}` : ""}`;
    }
    const github = path.match(/^\/api\/repo\/[^/]+\/[^/]+\/(readme|branches)$/);
    if (github) return `/api/repo/:owner/:repo/${github[1]}`;
    return "/api/repo/:repoId";
  }
  if (/^\/api\/billing\/draft\/[^/]+$/.test(path)) return "/api/billing/draft/:id";
  if (/^\/anonymize\/[^/]+$/.test(path)) return "/anonymize";
  if (/^\/conference\/[^/]+$/.test(path)) return "/conference/:id";
  if (path.startsWith("/w/")) return "/w/:repoId/:path";
  if (/^\/(r|repository)\//.test(path)) return "/r/:repoId/:path";
  if (/^\/api\/(pr|gist)\//.test(path)) return `/api/${path.split("/")[2]}/:id/:path`;
  if (/^\/(script|css|favicon|fonts|partials)\//.test(path)) return "/assets/:path";
  if (path.startsWith("/github/")) return "/github/:action";
  if (path.startsWith("/api/admin/")) return "/api/admin/:action";
  if (path.startsWith("/api/user/")) return "/api/user/:action";
  return "other";
}

export class RequestMetrics {
  private pending = new Map<string, { minute: number; data: Metric }>();
  dropped = 0;
  constructor(private capacity = 512, private now = () => Date.now()) {}
  get size() { return this.pending.size; }
  observe(metric: string, route: string, method: string, ms: number,
    detail: { bytes?: number; aborted?: boolean; error?: boolean; slow?: boolean } = {}) {
    const minute = Math.floor(this.now() / 60000) * 60000;
    const key = JSON.stringify([minute, metric, route, method]);
    let entry = this.pending.get(key);
    if (!entry) {
      if (this.pending.size >= this.capacity) { this.dropped++; return; }
      entry = { minute, data: { metric, route, method, count: 0, sumMs: 0, bytes: 0,
        aborted: 0, errors: 0, slow: 0, buckets: Array(LATENCY_BUCKETS.length + 1).fill(0) } };
      this.pending.set(key, entry);
    }
    const duration = Math.max(0, Number.isFinite(ms) ? ms : 0);
    const data = entry.data;
    data.count++; data.sumMs += Math.round(duration); data.bytes += detail.bytes || 0;
    data.aborted += Number(!!detail.aborted); data.errors += Number(!!detail.error); data.slow += Number(!!detail.slow);
    let bucket = LATENCY_BUCKETS.findIndex(bound => duration <= bound);
    if (bucket < 0) bucket = LATENCY_BUCKETS.length;
    data.buckets[bucket]++;
  }
  drain() { const entries = [...this.pending.values()]; this.pending.clear(); return entries; }
}
export const requestMetrics = new RequestMetrics();
let activeRequests = 0;
export function activeRequestCount() { return activeRequests; }
export function requestHeaders(): Record<string, string> {
  const id = context.getStore()?.id;
  return id ? { "x-request-id": id, "x-cache-traffic": cacheTraffic(), "x-parent-hop-id": context.getStore()!.hopId } : {};
}
export function cacheTraffic() { return context.getStore()?.traffic || "background"; }
export function recordCacheHit(cache: "source" | "transformed", hit: boolean) {
  if (context.getStore()) requestMetrics.observe(`${cache}_${hit ? "hit" : "miss"}`, "all", "all", 0);
}

/** Capture the context now: worker admission can resume from another request's callback. */
export function startStage(stage: Stage) {
  const started = performance.now();
  const trace = context.getStore();
  const stop = trace?.timing.start(stage);
  let ended = false;
  return (error = false) => {
    if (ended) return; ended = true;
    if (!trace) return;
    const ms = performance.now() - started;
    stop?.();
    requestMetrics.observe(stage, "all", "all", ms, { error });
  };
}
export async function measureStage<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
  const done = startStage(stage);
  try { const value = await work(); done(); return value; }
  catch (error) { done(true); throw error; }
}

export function monitorRequests(service: Service, metrics = requestMetrics,
  log: Pick<typeof logger, "info" | "warn"> = logger): RequestHandler {
  return (req, res, next) => {
    const forwarded = service === "streamer" ? req.get("x-request-id") : undefined;
    const id = validTraceId(forwarded) ? forwarded : randomUUID();
    const forwardedTraffic = service === "streamer" ? req.get("x-cache-traffic") : undefined;
    const traffic = forwardedTraffic && ["file", "website", "zip", "monitor", "background"].includes(forwardedTraffic)
      ? forwardedTraffic : /uptime|healthcheck|monitor/i.test(req.get("user-agent") || "") ? "monitor"
      : /\/zip(?:[/?]|$)|\/download(?:[/?]|$)/.test(req.originalUrl) ? "zip"
      : req.originalUrl.startsWith("/w/") ? "website" : "file";
    const started = performance.now();
    const hopId = randomUUID();
    const parent = service === "streamer" ? req.get("x-parent-hop-id") : undefined;
    const parentHopId = validTraceId(parent) ? parent : undefined;
    const trace = { id, hopId, service, traffic, timing: new RequestTiming(started) };
    const route = requestRoute(req.originalUrl, service, req.method);
    const reproduction = service === "api" ? requestReproduction(req.originalUrl, req.method) : {};
    const method = methods.has(req.method) ? req.method : "OTHER";
    let firstByteMs: number | undefined;
    let transferDone: (() => void) | undefined;
    let bytes = 0;
    let ended = false;
    // Handlers add repoId, userId and viewer to this object after next() runs.
    const logStore: LogContext = { ...reproduction, requestId: id, hopId, parentHopId, service, route, method };
    activeRequests++;
    res.setHeader("X-Request-ID", id);
    const writeHead = res.writeHead;
    res.writeHead = function (this: typeof res, ...args: unknown[]): typeof res {
      if (firstByteMs == null) { firstByteMs = performance.now() - started; transferDone = trace.timing.start("transfer"); }
      return Reflect.apply(writeHead, this, args);
    };
    const count = (chunk: unknown, encoding: unknown) => {
      if (req.method === "HEAD") return;
      if (typeof chunk === "string") bytes += Buffer.byteLength(chunk, typeof encoding === "string" ? encoding as BufferEncoding : undefined);
      else if (chunk instanceof Uint8Array) bytes += chunk.byteLength;
    };
    // Preserve callbacks, return values and receiver. Installed before compression,
    // these count encoded body bytes without changing stream backpressure.
    const write = res.write;
    res.write = function (this: typeof res, ...args: unknown[]): boolean {
      count(args[0], args[1]);
      return Reflect.apply(write, this, args);
    };
    const end = res.end;
    res.end = function (this: typeof res, ...args: unknown[]): typeof res {
      count(args[0], args[1]);
      return Reflect.apply(end, this, args);
    };
    const done = () => {
      if (ended) return; ended = true;
      activeRequests--;
      res.removeListener("finish", done); res.removeListener("close", done);
      transferDone?.();
      const ms = performance.now() - started;
      const aborted = !res.writableFinished;
      const transfer = /\/(file|zip)(?:\/|$)/.test(route) || route.startsWith("/w/") || service === "streamer";
      const slow = ms > (transfer ? 10000 : 1000);
      metrics.observe("request", route, method, ms, { bytes, aborted, error: res.statusCode >= 500, slow });
      if (firstByteMs != null) metrics.observe("first_byte", route, method, firstByteMs);
      const responseMs = firstByteMs == null ? null : Math.max(0, ms - firstByteMs);
      const detail = { ...reproduction, requestId: id, service, method, route, status: res.statusCode,
        outcome: aborted ? "interrupted" : "completed", ms: Math.round(ms), firstByteMs: firstByteMs == null ? null : Math.round(firstByteMs),
        responseMs: responseMs == null ? null : Math.round(responseMs),
        bytesPerSecond: responseMs != null && responseMs >= 1 && bytes > 0 ? Math.round(bytes * 1000 / responseMs) : null,
        bytes, expectedBytes: expectedResponseBytes(req.method, res.statusCode, res.getHeader("content-length")),
        endpointKind: service === "streamer" ? "internal" : "public", hopId, parentHopId,
        ...(aborted ? responseEvidence(res, req.aborted) : {}), ...trace.timing.finish(started + ms) };
      // "close" can fire outside the request's async context; read the store directly.
      logContext.run(logStore, () => {
        if (slow || aborted) log.warn(aborted ? "request interrupted" : "slow request", detail);
        else if (!route.includes("healthcheck")) log.info("request", detail);
      });
    };
    res.once("finish", done); res.once("close", done);
    context.run(trace, () => logContext.run(logStore, next));
  };
}
