import { errorDiagnostics } from "./log-diagnostics";
import { logRecord } from "./log-record";
import { redactSecrets } from "./redact-secrets";
import { createRedisClient, RedisClient } from "./redis-client";
import config from "../config";

export const ERROR_LOG_KEY = "admin:errors";
export const ERROR_LOG_MAX = 5000;
export const ERROR_LOG_HOURLY_PREFIX = "admin:errors:hourly:";
export const ERROR_LOG_DROPPED_KEY = "admin:errors:dropped";
// 48h retention on the hourly counters: stats endpoint reads "last 24h" and
// "previous 24h" buckets — anything older has nothing to compare against.
export const ERROR_LOG_HOURLY_TTL = 48 * 60 * 60;
// Hard cap on the JSON payload stored per entry. The recent detail() change
// (commit 6f418d6) can produce kilobyte payloads; without a cap the read
// path pulls multiple MB on every poll.
const MAX_PAYLOAD_BYTES = 4096;

export type Logger = {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function resolveThreshold(): number {
  const raw = (process.env.LOG_LEVEL || "").toLowerCase() as Level;
  if (raw in LEVEL_ORDER) return LEVEL_ORDER[raw];
  return process.env.NODE_ENV === "production"
    ? LEVEL_ORDER.info
    : LEVEL_ORDER.debug;
}

const threshold = resolveThreshold();

let redisClient: RedisClient | null = null;
let redisDisabled = false;

function getRedis(): RedisClient | null {
  if (redisDisabled) return null;
  if (redisClient) return redisClient;
  try {
    redisClient = createRedisClient({
      disableOfflineQueue: true,
      commandsQueueMaxLength: 128,
      socket: {
        host: config.REDIS_HOSTNAME,
        port: config.REDIS_PORT,
        // Give up on first failure — we don't want the redis client's
        // reconnect timer keeping the event loop alive (breaks unit tests
        // that just import the logger), and we don't want logger.error to
        // recursively retrigger if redis is down.
        reconnectStrategy: false,
      },
    }) as RedisClient;
    redisClient.on("error", () => {
      if (redisDisabled) return;
      redisDisabled = true;
      const c = redisClient;
      redisClient = null;
      if (c?.isOpen) {
        c.destroy();
      }
    });
    redisClient.connect().catch(() => {
      redisDisabled = true;
    });
    return redisClient;
  } catch {
    redisDisabled = true;
    return null;
  }
}

// In-process counter for entries that couldn't be persisted (no Redis client,
// disconnected, or Redis-side rejection). Mirrors `admin:errors:dropped` once
// Redis is back. Read by /admin/errors/stats so the admin page surfaces
// "you're losing logs" instead of silently rendering an empty table.
let droppedInProcess = 0;
let droppedOutput = 0;
let outputBroken = false;
let errorOutputBroken = false;
// A closed log reader must not become an uncaught EPIPE on the serving process.
process.stdout.on("error", () => { outputBroken = true; });
process.stderr.on("error", () => { errorOutputBroken = true; });
export function getDroppedOutput() { return droppedOutput; }
let reportedDrops = 0;
let dropReportWatermark: number | undefined;
/** Advance only after the output stream acknowledges the report's write. */
export function reportOutputDrops(report: (fields: { droppedLogs: number; droppedLogsInterval: number }) => void) {
  const before = droppedOutput;
  const previous = dropReportWatermark;
  dropReportWatermark = before;
  try { report({ droppedLogs: before, droppedLogsInterval: Math.max(0, before - reportedDrops) }); }
  finally { dropReportWatermark = previous; }
}
export function getInProcessDropped(): number {
  return droppedInProcess;
}

function trimStack(s: unknown): unknown {
  if (typeof s === "string" && s.length > 800) {
    return s.slice(0, 800) + "…[truncated]";
  }
  return s;
}
function trimErrorLike(o: Record<string, unknown>): Record<string, unknown> {
  const out = { ...o };
  if (typeof out.stack === "string") out.stack = trimStack(out.stack);
  if (out.cause && typeof out.cause === "object") {
    out.cause = trimErrorLike(out.cause as Record<string, unknown>);
  }
  if (out.err && typeof out.err === "object") {
    out.err = trimErrorLike(out.err as Record<string, unknown>);
  }
  return out;
}
function trimRawArg(a: unknown): unknown {
  if (!a || typeof a !== "object") return a;
  return trimErrorLike(a as Record<string, unknown>);
}

function clampPayload(entry: {
  ts: string;
  level: "warn" | "error";
  module: string;
  message: string;
  raw: unknown[];
}): string {
  // Cap raw to first 3 args and trim long stacks before stringifying.
  if (entry.raw.length > 3) entry.raw = entry.raw.slice(0, 3);
  entry.raw = entry.raw.map(trimRawArg);
  let s = JSON.stringify(entry);
  if (s.length <= MAX_PAYLOAD_BYTES) return s;
  // Step 1: keep just the first arg (typically the human message + the
  // structured detail object).
  entry.raw = entry.raw.slice(0, 1);
  s = JSON.stringify(entry);
  if (s.length <= MAX_PAYLOAD_BYTES) return s;
  // Step 2: strip heavy nested fields (err, cause, upstreamBody) but keep
  // the flat diagnostic fields (code, httpStatus, repoId, url, …).
  const first = entry.raw[0];
  if (first && typeof first === "object" && !Array.isArray(first)) {
    const slim = { ...(first as Record<string, unknown>) };
    delete slim.err;
    delete slim.cause;
    delete slim.stack;
    delete slim.upstreamBody;
    entry.raw = [slim];
    s = JSON.stringify(entry);
    if (s.length <= MAX_PAYLOAD_BYTES) return s;
  }
  // Keep reproduction/correlation when bounded paths plus diagnostic stacks exceed
  // the mirror limit. Reduce frame depth and drop secondary measurements first.
  if (first && typeof first === "object" && !Array.isArray(first)) {
    const diagnostic = first as Record<string, unknown>;
    const compact: Record<string, unknown> = {};
    for (const key of ["timestamp", "severity", "service", "event", "module", "release", "requestId", "jobId", "method", "route", "requestPath", "repoId", "pullRequestId", "gistId", "userId", "viewer", "httpStatus", "status", "errorCode", "errorType", "causeType", "code", "message"]) {
      if (diagnostic[key] !== undefined) compact[key] = diagnostic[key];
    }
    for (const key of ["errorStack", "causeStack"]) {
      if (typeof diagnostic[key] === "string") compact[key] = diagnostic[key].split("\n")[0];
    }
    entry.raw = [compact];
    s = JSON.stringify(entry);
    if (s.length <= MAX_PAYLOAD_BYTES) return s;
  }
  // Step 3: nothing left to trim — replace with a placeholder so the entry
  // still shows up in the list.
  entry.raw = [{ truncated: true, originalBytes: s.length }];
  return JSON.stringify(entry);
}

// Map a logged entry to the bucket the admin UI uses. Mirrors the inline
// logic in /errors/stats so server and client agree on what "5xx / 4xx /
// info" means.
function bucketFor(
  detail: Record<string, unknown> | undefined,
  level: "warn" | "error"
): "error" | "warn" | "info" {
  const s =
    detail && typeof detail.httpStatus === "number"
      ? (detail.httpStatus as number)
      : detail && typeof detail.status === "number"
        ? (detail.status as number)
        : null;
  if (typeof s === "number") {
    if (s >= 500) return "error";
    if (s === 401 || s === 403 || s === 404) return "info";
    if (s >= 400) return "warn";
  }
  return level === "error" ? "error" : "warn";
}

function hourKey(ts: string): string {
  // YYYYMMDDHH in UTC — sortable, lexicographically aligns with time.
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  return `${ERROR_LOG_HOURLY_PREFIX}${y}${m}${day}${h}`;
}

function persistError(entry: {
  ts: string;
  level: "warn" | "error";
  module: string;
  message: string;
  raw: unknown[];
}) {
  if (process.env.LOG_REDIS_MIRROR === "off") return;
  const client = getRedis();
  if (!client || !client.isReady) {
    droppedInProcess++;
    return;
  }
  // Pre-compute the structured fields the stats endpoint needs so the read
  // path doesn't have to parse the JSON list at all.
  const detail = entry.raw.find(
    (a) => a && typeof a === "object" && !Array.isArray(a)
  ) as Record<string, unknown> | undefined;
  const bucket = bucketFor(detail, entry.level);
  const code =
    (detail && typeof detail.code === "string"
      ? (detail.code as string)
      : "") ||
    (detail && typeof detail.message === "string"
      ? (detail.message as string)
      : "") ||
    "_";
  // Routine client misuse (401/403/404 and the allowlisted "expected" 4xx
  // codes below) drowns out real errors in the recent-entries ring. Keep the
  // hourly counters so spikes still show on the admin page, but don't push
  // these entries into the bounded list.
  const noisyCodes = new Set([
    "repository_expired",
    "repository_not_ready",
    "repoId_already_used",
    "invalid_repoId",
    "page_not_supported_on_different_branch",
  ]);
  const skipRing = bucket === "info" || noisyCodes.has(code);
  const hKey = hourKey(entry.ts);
  const tx = client.multi();
  if (!skipRing) {
    tx.lPush(ERROR_LOG_KEY, clampPayload(entry)).lTrim(
      ERROR_LOG_KEY,
      0,
      ERROR_LOG_MAX - 1
    );
  }
  tx.hIncrBy(hKey, "total", 1)
    .hIncrBy(hKey, `bucket:${bucket}`, 1)
    .hIncrBy(hKey, `level:${entry.level}`, 1)
    .hIncrBy(hKey, `module:${entry.module}`, 1)
    .hIncrBy(hKey, `cb:${bucket}:${code}`, 1)
    .expire(hKey, ERROR_LOG_HOURLY_TTL)
    .exec()
    .catch(() => {
      droppedInProcess++;
      // Best-effort flush of the in-process counter to redis so the admin UI
      // sees the same number across processes.
      const c = getRedis();
      if (c && c.isOpen) {
        c.incr(ERROR_LOG_DROPPED_KEY).catch(() => undefined);
      }
    });
}

function emit(level: Level, module: string, args: unknown[]) {
  if (LEVEL_ORDER[level] < threshold) return;
  const ts = new Date().toISOString();
  const record = logRecord(level, module, args);
  // stdout is a pipe in Docker. Respect backpressure without awaiting it or
  // building an unbounded userland queue. The next heartbeat reports losses.
  const output = outputBroken ? process.stderr : process.stdout;
  if (!(outputBroken && errorOutputBroken) && output.writableLength < 256 * 1024) {
    const watermark = dropReportWatermark;
    try { output.write(JSON.stringify(record) + "\n", error => {
      if (error) {
        if (output === process.stdout) outputBroken = true;
        else errorOutputBroken = true;
        droppedOutput++;
      } else if (watermark !== undefined) reportedDrops = Math.max(reportedDrops, watermark);
    }); }
    catch {
      if (output === process.stdout) outputBroken = true;
      else errorOutputBroken = true;
      droppedOutput++;
    }
  } else { droppedOutput++; }
  if (level === "error" || level === "warn") {
    persistError({
      ts,
      level,
      module,
      message: String(record.errorCode || record.event),
      raw: [{ ...record, message: record.errorCode || record.event, code: record.errorCode || record.event }],
    });
  }
}

export function createLogger(module: string): Logger {
  return {
    debug: (...args) => emit("debug", module, args),
    info: (...args) => emit("info", module, args),
    warn: (...args) => emit("warn", module, args),
    error: (...args) => emit("error", module, args),
  };
}

type ErrorLike = {
  name?: string;
  message?: string;
  stack?: string;
  status?: number;
  httpStatus?: number;
  upstreamStatus?: number;
  code?: string | number;
  cause?: unknown;
  request?: { url?: string; method?: string };
  response?: { url?: string; status?: number };
  detail?: () => string | undefined;
  url?: string | (() => string | undefined);
};

export function serializeError(err: unknown, seen = new WeakSet<object>(), depth = 0): Record<string, unknown> {
  if (err == null) return { value: err };
  if (typeof err !== "object") return { value: String(err) };

  if (seen.has(err) || depth >= 4) return { message: "error_details_truncated" };
  seen.add(err);
  const e = err as ErrorLike;
  const out: Record<string, unknown> = errorDiagnostics(err);
  if (e.name) out.name = e.name;
  if (e.message) out.message = e.message;

  // Octokit RequestError / HTTP-shaped errors: surface status + url + method,
  // skip the giant headers/response body dump.
  if (typeof e.status === "number") out.status = e.status;
  if (e.request?.url) out.url = e.request.url;
  if (e.request?.method) out.method = e.request.method;
  if (!e.request && e.response?.url) out.url = e.response.url;

  // AnonymousError carries an httpStatus and an inner cause.
  if (typeof e.httpStatus === "number") out.httpStatus = e.httpStatus;
  if (typeof e.upstreamStatus === "number") out.upstreamStatus = e.upstreamStatus;
  // Octokit's deprecated `code` getter emits a stack on every read. Only
  // inspect data properties so logging never invokes that getter.
  const code = Object.getOwnPropertyDescriptor(e, "code")?.value;
  if (code !== undefined && code !== e.message) out.code = code;
  if (typeof e.url === "function") {
    try {
      const u = e.url();
      if (u) out.url = u;
    } catch {
      /* ignore */
    }
  }
  if (typeof e.detail === "function") {
    try {
      const d = e.detail();
      if (d) out.detail = d;
    } catch {
      /* ignore */
    }
  }
  if (e.cause) out.cause = serializeError(e.cause, seen, depth + 1);

  // Only include the stack when there's nothing else useful — avoids dumping
  // a stack for handled HTTP errors but keeps debuggability for plain Errors.
  if (!out.status && !out.httpStatus && e.stack) out.stack = e.stack;

  return redactSecrets(out) as Record<string, unknown>;
}
