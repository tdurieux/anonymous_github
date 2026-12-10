import { endpoint } from "./admin-log-investigation";

// Admin › Logs: admins type LogsQL; this module bounds what reaches VictoriaLogs.
// Every query is wrapped as `_time:[start, end) (<q>)` and also sent with the
// start/end arguments, so a query cannot widen its own time range. Records are
// already sanitized by the Vector allowlist before they are stored.

export type LogsKind = "query" | "hits" | "facets";
export class InvalidLogsRequest extends Error {}

export const FACET_FIELDS = ["service", "severity", "event", "status", "route", "errorCode", "country", "uaFamily", "viaCloudflare", "upstreamHost", "release"];
// Extra fields a client may ask facets for (fields=a,b). Identifiers (requestId,
// repoId, userId) are left out: their values are unique, so they make poor facets.
export const EXTRA_FACET_FIELDS = ["module", "method", "queue", "viewer", "errorType", "causeType", "httpStatus", "upstreamStatus", "upstreamMethod", "upstreamEndpoint", "endpointKind", "outcome", "cancellationOrigin", "limit_req_status", "instance"];

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_SPAN_MS = 31 * 24 * 3600 * 1000;
const STEP_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const NICE_STEPS = [10, 30, 60, 300, 600, 900, 1800, 3600, 10800, 21600, 43200, 86400];
export const LOGS_TIMEOUT_MS = 10_000;
export const LOGS_BYTE_CAP = 4 * 1024 * 1024;
export const LOGS_CONCURRENCY = 4;
const MAX_VALUE = 4096;

const stepLabel = (seconds: number) => seconds % 86400 === 0 ? `${seconds / 86400}d` : seconds % 3600 === 0 ? `${seconds / 3600}h` : seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
/** A step that gives about 60 buckets over the range. */
export function autoStep(spanMs: number) {
  const target = spanMs / 1000 / 60;
  return NICE_STEPS.find(step => step >= target) || 86400;
}

/** Parentheses outside quoted strings must balance and never close more than they opened. */
export function balanced(q: string) {
  let depth = 0; let quote = "";
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (quote) { if (c === "\\" && quote !== "`") i++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return false;
  }
  return depth === 0 && !quote;
}

/** Validates the query string of one /api/admin/logs/* call. Unknown keys are rejected. */
export function logsRequest(query: Record<string, unknown>, kind: LogsKind, now = Date.now()) {
  const permitted = ["q", "start", "end", ...(kind === "query" ? ["limit"] : kind === "hits" ? ["step"] : ["fields"])];
  if (Object.keys(query).some(key => !permitted.includes(key)) || Object.values(query).some(value => typeof value !== "string")) throw new InvalidLogsRequest();
  const q = ((query.q as string) || "").trim();
  if (q.length > 2000 || /[\r\n\0]/.test(q)) throw new InvalidLogsRequest();
  const end = (query.end as string) || new Date(now).toISOString();
  const start = (query.start as string) || new Date(Date.parse(end) - 3600000).toISOString();
  if (!ISO.test(start) || !ISO.test(end)) throw new InvalidLogsRequest();
  const span = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(span) || span <= 0 || span > MAX_SPAN_MS) throw new InvalidLogsRequest();
  let limit = 200;
  if (query.limit !== undefined) {
    if (!/^\d{1,4}$/.test(query.limit as string)) throw new InvalidLogsRequest();
    limit = Number(query.limit);
    if (limit < 1 || limit > 1000) throw new InvalidLogsRequest();
  }
  let step = autoStep(span);
  if (query.step) {
    const match = (query.step as string).match(/^(\d{1,5})([smhd])$/);
    if (!match) throw new InvalidLogsRequest();
    step = Number(match[1]) * STEP_UNITS[match[2]];
    if (step < 10 || step > 86400 || span / 1000 / step > 2000) throw new InvalidLogsRequest();
  }
  let fields = FACET_FIELDS;
  if (query.fields) {
    const asked = (query.fields as string).split(",").map(field => field.trim()).filter(Boolean);
    if (asked.length > 20 || asked.some(field => !FACET_FIELDS.includes(field) && !EXTRA_FACET_FIELDS.includes(field))) throw new InvalidLogsRequest();
    fields = [...new Set([...FACET_FIELDS, ...asked])];
  }
  return { q, start, end, limit, step, stepLabel: stepLabel(step), fields };
}
export type LogsRequest = ReturnType<typeof logsRequest>;

/** The LogsQL sent to VictoriaLogs: the user's query in parentheses, inside the time range. */
export function wrapQuery(request: Pick<LogsRequest, "q" | "start" | "end">) {
  return `_time:[${request.start}, ${request.end}) (${request.q || "*"})`;
}

type Fetched = { status: number; text: string; truncated: boolean };
async function fetchCapped(url: string, body: URLSearchParams, signal: AbortSignal): Promise<Fetched> {
  const response = await fetch(url, { method: "POST", body, signal, redirect: "error", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  if (!response.body) return { status: response.status, text: "", truncated: false };
  const cap = response.ok ? LOGS_BYTE_CAP : 64 * 1024;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0; let truncated = false;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      if (bytes + part.value.byteLength > cap) { chunks.push(part.value.subarray(0, cap - bytes)); truncated = true; break; }
      bytes += part.value.byteLength; chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return { status: response.status, text: Buffer.concat(chunks).toString("utf8"), truncated };
}

const clip = (value: unknown) => typeof value === "string" && value.length > MAX_VALUE ? value.slice(0, MAX_VALUE) + "…" : value;
/** Drops VictoriaLogs stream internals and caps long values. */
export function logRow(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const row: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "_stream" || key === "_stream_id" || key.length > 200) continue;
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) row[key] = clip(value);
  }
  return typeof row._time === "string" ? row : null;
}

let active = 0;
type Outcome = { state: "ready" | "busy" | "unavailable" | "invalid_query"; error?: string; reason?: string };
/** Runs one bounded VictoriaLogs call: concurrency limit, timeout, byte cap, no redirects. */
async function call(path: string, params: Record<string, string>): Promise<Outcome & { fetched?: Fetched }> {
  let base: string | null;
  try { base = endpoint(process.env.ADMIN_LOG_URL); } catch { return { state: "unavailable", reason: "misconfigured" }; }
  if (!base) return { state: "unavailable", reason: "disabled" };
  if (active >= LOGS_CONCURRENCY) return { state: "busy" };
  active++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGS_TIMEOUT_MS); timer.unref();
  try {
    const fetched = await fetchCapped(base + path, new URLSearchParams(params), controller.signal);
    if (fetched.status === 400) return { state: "invalid_query", error: fetched.text.trim().slice(0, 300) || "The query is not valid LogsQL." };
    if (fetched.status < 200 || fetched.status >= 300) return { state: "unavailable", reason: "error" };
    return { state: "ready", fetched };
  } catch { return { state: "unavailable", reason: controller.signal.aborted ? "timeout" : "unreachable" }; }
  finally { controller.abort(); clearTimeout(timer); active--; }
}
const unbalanced = { state: "invalid_query" as const, error: "Unbalanced parentheses: every ( needs a matching )." };
const timeArgs = (request: LogsRequest) => ({ start: request.start, end: request.end });

/** Newest records first, `limit` at most. */
export async function queryLogs(request: LogsRequest) {
  if (!balanced(request.q)) return { ...unbalanced, rows: [], truncated: false };
  const query = `${wrapQuery(request)} | sort by (_time desc) | limit ${request.limit}`;
  const outcome = await call("/select/logsql/query", { query, limit: String(request.limit), ...timeArgs(request) });
  if (outcome.state !== "ready" || !outcome.fetched) return { state: outcome.state, error: outcome.error, reason: outcome.reason, rows: [], truncated: false };
  const lines = outcome.fetched.text.split("\n");
  if (outcome.fetched.truncated) lines.pop();
  const rows = lines.filter(Boolean).slice(0, request.limit).flatMap(line => { try { const row = logRow(JSON.parse(line)); return row ? [row] : []; } catch { return []; } });
  return { state: "ready" as const, rows, truncated: outcome.fetched.truncated, limit: request.limit };
}

/** Counts per bucket of `step`, one series per severity. */
export async function logHits(request: LogsRequest) {
  const base = { start: request.start, end: request.end, step: request.stepLabel, stepSeconds: request.step };
  if (!balanced(request.q)) return { ...unbalanced, ...base, series: [] };
  const outcome = await call("/select/logsql/hits", { query: wrapQuery(request), step: request.stepLabel, field: "severity", ...timeArgs(request) });
  if (outcome.state !== "ready" || !outcome.fetched || outcome.fetched.truncated) return { state: outcome.state === "ready" ? "unavailable" : outcome.state, error: outcome.error, reason: outcome.reason, ...base, series: [] };
  let parsed: { hits?: unknown };
  try { parsed = JSON.parse(outcome.fetched.text); } catch { return { state: "unavailable", ...base, series: [] }; }
  const series = (Array.isArray(parsed.hits) ? parsed.hits : []).slice(0, 20).flatMap((hit: { fields?: Record<string, unknown>; timestamps?: unknown[]; values?: unknown[]; total?: unknown }) => {
    const timestamps = Array.isArray(hit?.timestamps) ? hit.timestamps : [];
    const values = Array.isArray(hit?.values) ? hit.values : [];
    const points = timestamps.slice(0, 3000).flatMap((t, i) => typeof t === "string" && ISO.test(t) && Number.isFinite(Number(values[i])) ? [[t, Number(values[i])] as [string, number]] : []);
    const severity = String(hit?.fields?.severity ?? "").slice(0, 32) || "none";
    return [{ severity, total: Number(hit?.total) || points.reduce((sum, [, n]) => sum + n, 0), points }];
  });
  return { state: "ready" as const, ...base, series };
}

/**
 * The top 8 values of each facet field. The /facets endpoint reads every field of
 * every record in the range; selecting the allowlisted fields first lets
 * VictoriaLogs read only those columns (about 5x faster over 24 h in production).
 */
export async function logFacets(request: LogsRequest) {
  if (!balanced(request.q)) return { ...unbalanced, facets: [] };
  // request.fields only holds allowlisted names, so they are safe to interpolate.
  const query = `${wrapQuery(request)} | fields ${request.fields.join(", ")} | facets 8 keep_const_fields`;
  const outcome = await call("/select/logsql/query", { query, ...timeArgs(request) });
  if (outcome.state !== "ready" || !outcome.fetched || outcome.fetched.truncated) return { state: outcome.state === "ready" ? "unavailable" : outcome.state, error: outcome.error, reason: outcome.reason, facets: [] };
  const found = new Map<string, { value: string; hits: number }[]>();
  for (const line of outcome.fetched.text.split("\n")) {
    if (!line.trim()) continue;
    let row: { field_name?: unknown; field_value?: unknown; hits?: unknown };
    try { row = JSON.parse(line); } catch { return { state: "unavailable", facets: [] }; }
    const name = String(row?.field_name || "");
    if (!request.fields.includes(name) || typeof row.field_value !== "string" || !Number.isFinite(Number(row.hits))) continue;
    const values = found.get(name) || [];
    if (values.length < 8) values.push({ value: row.field_value.slice(0, 300), hits: Number(row.hits) });
    found.set(name, values);
  }
  for (const values of found.values()) values.sort((a, b) => b.hits - a.hits);
  return { state: "ready" as const, facets: request.fields.filter(field => found.get(field)?.length).map(field => ({ field, values: found.get(field)! })) };
}
