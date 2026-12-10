import { createHash } from "crypto";
import { validProjectId, validTraceId, validUserId } from "../core/log-context";
import { EXPECTED_CLIENT_ERRORS } from "./routes/route-utils";

// Groups safe admin log rows (already projected by admin-log-investigation) into
// issues: one per error code (or exception type), service and route. Pure and
// bounded so the central-log and Redis-history paths share it.
export type Row = Record<string, string | number>;
export type CauseSource = "github" | "limit" | "storage" | "network" | "code" | "configuration" | "unknown";
export interface Cause { source: CauseSource; label: string; summary: string; detail: string; evidence: string[] }

const TITLES: Record<string, string> = {
  github_rate_limit_exceeded: "GitHub rate limit reached",
  rate_limited: "Request rate limit reached",
  github_unavailable: "GitHub did not answer",
  upstream_error: "GitHub returned an error",
  upstream_timeout: "GitHub took too long to answer",
  github_token_invalid: "GitHub token is no longer valid",
  token_refresh_failed: "GitHub token could not be refreshed",
  token_expired: "Owner's GitHub token expired",
  github_app_reconnect_required: "GitHub App needs to be reconnected",
  github_app_disabled: "GitHub App disabled",
  repo_not_accessible: "Repository not accessible on GitHub",
  repo_access_limited: "GitHub limits access to the repository",
  unable_to_download: "Repository download failed",
  repository_tree_too_large: "Repository tree too large",
  repository_tree_incomplete: "Repository tree incomplete",
  file_listing_too_large: "File listing too large",
  storage_write_size_mismatch: "Storage write size mismatch",
  storage_delete_failed: "Storage could not delete files",
  zip_not_available: "ZIP download not available",
  zip_unsafe_entry_path: "ZIP entry with an unsafe path",
  preparation_interrupted: "Repository preparation interrupted",
  quota_exceeded: "Quota exceeded",
  server_error: "Internal error with no detail",
  invalid_signature: "Webhook signature rejected",
  webhook_processing_failed: "Webhook processing failed",
  ECONNRESET: "Connection reset", ECONNREFUSED: "Connection refused", ETIMEDOUT: "Connection timed out",
  ENOTFOUND: "Host not found", EPIPE: "Connection closed while writing", ABORT_ERR: "Request aborted",
};
const GITHUB_CODES = new Set(["github_unavailable", "upstream_error", "upstream_timeout", "repo_not_accessible", "repo_access_limited", "unable_to_download"]);
const LIMIT_CODES = new Set(["github_rate_limit_exceeded", "rate_limited"]);
const CONFIG_CODES = new Set(["github_token_invalid", "token_refresh_failed", "token_expired", "github_app_reconnect_required", "github_app_disabled", "invalid_signature"]);
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EPIPE"]);
const IGNORED = new Set(["process_heartbeat", "queue_heartbeat", "process_started", "job_started", "job_completed", "deployment"]);
// Request envelopes repeat a failure that a more specific record of the same request describes.
const ENVELOPES = new Set(["edge_request", "request_completed"]);
const ACCOUNT_ROLES = new Set(["owner", "coauthor", "admin"]);

export const statusOf = (row: Row) => Number(row.status || row.httpStatus) || 0;
const codeOf = (row: Row) => String(row.errorCode || row.errorType || (row.event === "edge_request" ? `edge_${statusOf(row) || "5xx"}` : row.event) || "unknown");

export type RecordKind = "issue" | "expected" | "slow" | "interrupted" | "external" | "ignored";
export function recordKind(row: Row): RecordKind {
  if (row.event === "request_slow") return "slow";
  if (row.event === "request_cancelled" || row.outcome === "interrupted") return "interrupted";
  if (row.event === "external_request") return "external";
  if (IGNORED.has(String(row.event))) return "ignored";
  const status = statusOf(row);
  if (status >= 500) return "issue";
  if (status >= 400 && status !== 429) return "expected";
  if (EXPECTED_CLIENT_ERRORS.has(String(row.errorCode))) return "expected";
  if (row.severity === "info" || row.severity === "debug") return row.errorCode ? "expected" : "ignored";
  return "issue";
}

/**
 * Without an error code, the code or type alone says little: every TypeError in
 * the API would share one issue. The first app stack frame (or the module that
 * logged it) tells those crash sites apart.
 */
function uncodedSite(row: Row) {
  if (row.errorCode || row.event === "edge_request") return "";
  return firstFrame(row.errorStack) || String(row.module || "");
}

const SERVICE_NAMES: Record<string, string> = { mongodb: "MongoDB", redis: "Redis", backup: "Backup" };
// Modules that name a layer, not a place: "route" logged it, "application" is the fallback.
const GENERIC_MODULES = new Set(["", "application", "route", "requests", "queue", "undefined"]);
/** The edge proxy answered 5xx itself: no application record shares its request ID. */
export function edgeTitle(status: number) {
  if (status === 504) return "App timed out (nginx 504)";
  if (status === 502 || status === 503 || !status) return `App unreachable (nginx ${status || "5xx"})`;
  return `Proxy error (nginx ${status})`;
}
const capital = (text: string) => text.replace(/^./, c => c.toUpperCase());

export function issueTitle(row: Row) {
  const code = codeOf(row);
  if (TITLES[code]) return TITLES[code];
  if (row.event === "edge_request") return edgeTitle(statusOf(row));
  const frame = firstFrame(row.errorStack);
  const module = GENERIC_MODULES.has(String(row.module || "")) ? "" : String(row.module);
  const site = frame || module;
  const at = site ? ` in ${site}` : "";
  if (!row.errorCode && row.errorType) return `${row.errorType}${at}`;
  if (row.event === "job_failed" && !row.errorCode) return `Background job failed${at}${row.queue ? ` (${row.queue})` : ""}`;
  if (!row.errorCode && (!row.event || row.event === "application_log" || row.event === "infrastructure_log")) {
    // A generic log line: name it by severity, then where it came from.
    const word = row.severity === "warn" ? "warning" : "error";
    const service = SERVICE_NAMES[String(row.service)];
    if (service) return `${service} ${word}`;
    const route = row.route && !(row.service === "streamer" && row.route === "/api") ? ` on ${row.route}` : "";
    return `${capital(word)}${at}${route}` + (at || route ? "" : ` in ${row.service || "an unknown service"}`);
  }
  return capital(code.replace(/_/g, " ")) + (row.errorCode ? "" : at);
}

export function issueId(row: Row) {
  // One cause (a GitHub limit, an outage) hits many routes: routes are listed inside the issue.
  return createHash("sha256").update(JSON.stringify([codeOf(row), String(row.service || ""), uncodedSite(row)])).digest("hex").slice(0, 16);
}

const time = (row: Row) => Date.parse(String(row.timestamp));
const median = (values: number[]) => { const s = values.slice().sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const seconds = (ms: number) => ms >= 1000 ? `${(ms / 1000).toFixed(1).replace(/\.0$/, "")} s` : `${Math.round(ms)} ms`;
const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const hostLabel = (host: string) => host === "storage" ? "Storage" : /github/.test(host) ? "GitHub" : host === "other" ? "An external service" : host;
function firstFrame(stack: unknown) {
  // The first frame in our code: dependencies and Node internals say little about the crash site.
  const line = String(stack || "").split("\n").find(value => /\(?[\w./-]+\.[jt]s:\d+/.test(value) && !/node_modules|node:/.test(value));
  const match = line?.match(/([\w-]+\.[jt]s):(\d+)/);
  return match ? `${match[1]}:${match[2]}` : "";
}

/** Derives a likely cause from the error code, status, timings and the request's external calls. */
export function deriveCause(rows: Row[], external: Row[] = []): Cause {
  const sample = rows[0] || {};
  const code = String(sample.errorCode || "");
  const status = statusOf(sample);
  const requests = new Set(rows.map(row => row.requestId).filter(validTraceId));
  const failedCalls = external.filter(row => validTraceId(row.requestId) && requests.has(row.requestId as string) && (Number(row.upstreamStatus) >= 400 || row.errorCode));
  const durations = rows.map(row => Number(row.ms)).filter(Number.isFinite);
  const evidence: string[] = [];
  if (sample.event === "edge_request") {
    const timedOut = status === 504;
    return { source: "network", label: "Proxy", summary: timedOut ? "The app did not answer the proxy in time." : "Proxy could not reach the app.",
      detail: "No application record shares these request IDs: the request never reached the app, or the app crashed before logging it.", evidence };
  }
  if (durations.length > 1) evidence.push(`Durations ${seconds(Math.min(...durations))} – ${seconds(Math.max(...durations))}, median ${seconds(median(durations))}.`);
  if (failedCalls.length) {
    const groups = new Map<string, { host: string; status: number; method: string; endpoint: string; code: string; requests: Set<string>; calls: number }>();
    for (const call of failedCalls) {
      const key = [call.upstreamHost, call.upstreamStatus, call.upstreamMethod, call.upstreamEndpoint, call.errorCode].join(" ");
      const group = groups.get(key) || { host: String(call.upstreamHost || "other"), status: Number(call.upstreamStatus) || 0, method: String(call.upstreamMethod || ""),
        endpoint: String(call.upstreamEndpoint || ""), code: String(call.errorCode || ""), requests: new Set(), calls: 0 };
      group.requests.add(call.requestId as string); group.calls++; groups.set(key, group);
    }
    const top = [...groups.values()].sort((a, b) => b.requests.size - a.requests.size || b.calls - a.calls)[0];
    const who = hostLabel(top.host);
    // A call can carry an error code with a 2xx status (the body was cut off mid-stream): name the code, not the status.
    const what = top.status >= 400 ? `answered ${top.status}` : `failed with ${top.code || "a connection error"}${top.status ? ` after answering ${top.status}` : ""}`;
    const where = top.endpoint ? ` on ${top.method ? top.method + " " : ""}${top.endpoint}` : "";
    const retries = top.calls > top.requests.size ? ` Retries (${Math.round(top.calls / top.requests.size)} calls per request) also failed.` : "";
    // ABORT_ERR is our own AbortController firing (visitor gone or app timeout), not an upstream failure.
    if (top.code === "ABORT_ERR" && top.status < 400) {
      evidence.unshift(`${plural(failedCalls.length, "aborted external call")} recorded for these requests.`);
      return { source: "network", label: "Aborted",
        summary: `The app aborted its ${who} call${where}${top.status ? ` after ${who} answered ${top.status}` : ""} in ${top.requests.size} of ${requests.size} failures.`,
        detail: "The visitor disconnected or an app timeout fired while the response was streaming; the upstream service itself answered.", evidence };
    }
    const source: CauseSource = top.host === "storage" ? "storage" : /github/.test(top.host) ? (top.status === 429 || top.status === 403 ? "limit" : "github") : "network";
    evidence.unshift(`${plural(failedCalls.length, "failed external call")} recorded for these requests.`);
    return { source, label: source === "storage" ? "Storage" : source === "limit" ? "GitHub limit" : source === "github" ? "GitHub" : "Network",
      summary: `${who} ${what}${where} in ${top.requests.size} of ${requests.size} failures.`,
      detail: `${retries.trim()}${retries ? " " : ""}${source === "github" ? "This points at GitHub, not at the app." : source === "storage" ? "This points at the storage backend." : ""}`.trim(), evidence };
  }
  if (LIMIT_CODES.has(code) || status === 429) {
    const fast = durations.filter(ms => ms < 20).length;
    if (durations.length && fast * 2 >= durations.length) {
      return { source: "limit", label: "GitHub limit", summary: `${fast} of ${rows.length} requests returned 429 in under 20 ms.`,
        detail: "That is too fast for a GitHub call: the app answered from its remembered limit state without calling GitHub.", evidence };
    }
    return { source: "limit", label: "GitHub limit", summary: "GitHub's rate limit for the token or installation was exhausted.",
      detail: "The records do not say which token or installation ran out.", evidence };
  }
  if (CONFIG_CODES.has(code)) return { source: "configuration", label: "Configuration", summary: `The app recorded ${code}: a credential or app setting needs attention.`, detail: "", evidence };
  if (/^storage_/.test(code) || sample.module === "s3" || sample.upstreamHost === "storage") {
    return { source: "storage", label: "Storage", summary: `The storage backend failed (${code || sample.errorType || "no code"}).`, detail: "", evidence };
  }
  if (GITHUB_CODES.has(code)) {
    const subject = rows.some(row => row.jobId) && !rows.some(row => row.requestId) ? "Jobs" : "Requests";
    const low = Math.min(...durations), high = Math.max(...durations);
    const waited = durations.length ? ` ${subject} waited ${low === high ? seconds(low) : `${seconds(low)} – ${seconds(high)}`}, then gave up.` : "";
    return { source: "github", label: "GitHub", summary: `The app recorded ${code} for ${plural(rows.length, "record")}.${waited}`,
      detail: "No external call records were found for these requests, so GitHub's own answer is not known.", evidence };
  }
  if (NETWORK_CODES.has(code)) return { source: "network", label: "Network", summary: `A connection to another service failed (${code}).`, detail: "", evidence };
  const frame = firstFrame(sample.errorStack);
  if (sample.errorType && (frame || sample.errorStack)) {
    return { source: "code", label: "Our code", summary: `${sample.errorType}${frame ? ` thrown at ${frame}` : " thrown"}.`,
      detail: sample.causeType ? `Caused by ${sample.causeType}.` : "", evidence };
  }
  return { source: "unknown", label: "Unknown", summary: "No cause recorded: the records have no exception, stack or external call.", detail: "", evidence };
}

export interface IssueOptions { start: string; end: string; external?: Row[]; deployments?: Row[]; buckets?: number; occurrences?: number }
type Bucket = { rows: Row[]; first: number; last: number };

const occurrence = (row: Row, envelope?: Envelope) => Object.fromEntries([...["timestamp", "requestId", "jobId", "repoId", "userId", "viewer", "requestPath", "method", "route", "status", "httpStatus", "ms", "release", "service", "errorCode", "errorType", "event", "module", "severity"]
  .filter(key => row[key] !== undefined && row[key] !== "").map(key => [key, row[key]]),
...(envelope?.route ? [["publicRoute", envelope.route], ["publicMethod", envelope.method || row.method || ""]] : [])]);

function countBy(rows: Row[], key: "repoId" | "userId", valid: (value: unknown) => boolean) {
  const map = new Map<string, { id: string; count: number; last: string }>();
  for (const row of rows) {
    const id = row[key];
    if (!valid(id)) continue;
    const entry = map.get(id as string) || { id: id as string, count: 0, last: String(row.timestamp) };
    entry.count++; if (time(row) > Date.parse(entry.last)) entry.last = String(row.timestamp);
    map.set(id as string, entry);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || Date.parse(b.last) - Date.parse(a.last));
}
/** Top values of one field, for the issue page's tag summary. */
function distribution(values: unknown[], limit = 5) {
  const map = new Map<string, number>();
  let total = 0;
  for (const value of values) {
    if (value === undefined || value === null || value === "") continue;
    total++; map.set(String(value), (map.get(String(value)) || 0) + 1);
  }
  return { total, values: [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([value, count]) => ({ value, count })) };
}

/** A streamer answers the API on an internal hop ("POST /api"): never the route a visitor asked for. */
export const internalRoute = (row: Row) => row.service === "streamer" && row.route === "/api";
// The request envelopes (edge proxy, API request log) of one request: the public route and how many edge 5xx it caused.
type Envelope = { route: string; method: string; edge: number; edgeStatus: number };
function envelopesByRequest(rows: Row[]) {
  const map = new Map<string, Envelope>();
  for (const row of rows) {
    if (!validTraceId(row.requestId)) continue;
    const entry = map.get(row.requestId as string) || { route: "", method: "", edge: 0, edgeStatus: 0 };
    const route = String(row.route || "");
    const usable = route && route !== "other" && !internalRoute(row);
    if (row.event === "edge_request") {
      entry.edge++; entry.edgeStatus = statusOf(row);
      if (usable) { entry.route = route; entry.method = String(row.method || ""); }
    } else if (usable && !entry.route) { entry.route = route; entry.method = String(row.method || ""); }
    map.set(row.requestId as string, entry);
  }
  return map;
}

const DEPLOY_MARGIN = 2 * 60000;
/** Edge 5xx that happened within two minutes of a deployment (or an app restart, its trace when deploys are not logged). */
function deployOverlap(rows: Row[], deployments: Row[]) {
  const marks = deployments.map(row => ({ t: time(row), kind: row.event === "deployment" ? "deploy" : "restart", release: String(row.release || "") }))
    .filter(mark => Number.isFinite(mark.t));
  if (!marks.length) return null;
  let count = 0; let kind = "restart"; let release = "";
  for (const row of rows) {
    const hit = marks.find(mark => Math.abs(mark.t - time(row)) <= DEPLOY_MARGIN);
    if (!hit) continue;
    count++;
    if (hit.kind === "deploy" || kind !== "deploy") { kind = hit.kind; if (hit.release && hit.release !== "unknown") release = hit.release; }
  }
  return count ? { count, kind, release: release || null, label: kind === "deploy" ? "During deploy" : "During restart" } : null;
}

/** Splits rows into issues, expected responses and excluded noise. */
export function buildIssues(rows: Row[], options: IssueOptions) {
  const start = Date.parse(options.start), end = Date.parse(options.end);
  const size = options.buckets || 24, step = Math.max(1, (end - start) / size);
  const inWindow = rows.filter(row => { const t = time(row); return Number.isFinite(t) && t >= start && t <= end; });
  const excluded = { slow: 0, interrupted: 0 };
  const expected = new Map<string, { code: string; status: number; count: number; last: string }>();
  const external = [...(options.external || [])];
  const deployments = [...(options.deployments || [])];
  const candidates: Row[] = [];
  for (const row of inWindow) {
    const kind = recordKind(row);
    if (row.event === "deployment" || row.event === "process_started") deployments.push(row);
    if (kind === "slow" || kind === "interrupted") excluded[kind]++;
    else if (kind === "external") external.push(row);
    else if (kind === "expected") {
      const key = `${codeOf(row)}:${statusOf(row)}`;
      const entry = expected.get(key) || { code: codeOf(row), status: statusOf(row), count: 0, last: String(row.timestamp) };
      entry.count++; if (time(row) > Date.parse(entry.last)) entry.last = String(row.timestamp);
      expected.set(key, entry);
    } else if (kind === "issue") candidates.push(row);
  }
  // An edge 5xx or API envelope that shares its request ID with a specific app record
  // is evidence on that record's issue (its public route, an "edge" count), not an issue of its own.
  const specific = new Set(candidates.filter(row => !ENVELOPES.has(String(row.event))).map(row => row.requestId).filter(validTraceId));
  const envelopes = envelopesByRequest(candidates.filter(row => ENVELOPES.has(String(row.event)) && specific.has(row.requestId as string)));
  const issueRows = candidates.filter(row => !(ENVELOPES.has(String(row.event)) && specific.has(row.requestId as string)));
  const releases = issueRows.filter(row => row.release && row.release !== "unknown").sort((a, b) => time(b) - time(a)).map(row => String(row.release));
  const newest = releases[0];
  const mixedReleases = new Set(releases).size > 1;
  const groups = new Map<string, Bucket>();
  for (const row of issueRows) {
    const id = issueId(row);
    const group = groups.get(id) || { rows: [], first: Infinity, last: -Infinity };
    group.rows.push(row); group.first = Math.min(group.first, time(row)); group.last = Math.max(group.last, time(row));
    groups.set(id, group);
  }
  const externalByRequest = new Map<string, Row[]>();
  for (const call of external) if (validTraceId(call.requestId)) externalByRequest.set(call.requestId as string, [...(externalByRequest.get(call.requestId as string) || []), call]);
  const issues = [...groups.entries()].map(([id, group]) => {
    const sorted = group.rows.sort((a, b) => time(b) - time(a));
    const sample = sorted[0];
    const firstRow = sorted[sorted.length - 1];
    const envelopeOf = (row: Row) => validTraceId(row.requestId) ? envelopes.get(row.requestId as string) : undefined;
    const trend = Array.from({ length: size }, () => 0);
    for (const row of sorted) trend[Math.min(size - 1, Math.max(0, Math.floor((time(row) - start) / step)))]++;
    const requests = new Set(sorted.map(row => row.requestId).filter(validTraceId));
    const jobs = new Set(sorted.map(row => row.jobId).filter(validTraceId));
    const repos = countBy(sorted, "repoId", validProjectId);
    const users = countBy(sorted, "userId", validUserId);
    // "visitor" is signed in without a role on the repository; "anonymous" has no session.
    const viewers = { signedIn: 0, visitors: 0, anonymous: 0, notRecorded: 0 };
    for (const row of sorted) viewers[ACCOUNT_ROLES.has(String(row.viewer)) ? "signedIn" : row.viewer === "visitor" ? "visitors" : row.viewer === "anonymous" ? "anonymous" : "notRecorded"]++;
    // The route the visitor asked for: from the request's envelope when the failing record is an internal hop.
    const publicRoute = (row: Row) => {
      const envelope = envelopeOf(row);
      if (envelope?.route) return { route: envelope.route, method: envelope.method || String(row.method || "") };
      const route = String(row.route || "");
      return route && route !== "other" && !internalRoute(row) ? { route, method: String(row.method || "") } : null;
    };
    const routeCounts = new Map<string, { route: string; method: string; count: number; last: string }>();
    let internalHops = 0;
    for (const row of sorted) {
      const found = publicRoute(row) || (row.queue ? { route: `job ${row.queue}`, method: "" } : null);
      if (!found) { if (internalRoute(row)) internalHops++; continue; }
      const key = `${found.method} ${found.route}`;
      const entry = routeCounts.get(key) || { route: found.route, method: found.method, count: 0, last: String(row.timestamp) };
      entry.count++; routeCounts.set(key, entry);
    }
    const routes = [...routeCounts.values()].sort((a, b) => b.count - a.count || Date.parse(b.last) - Date.parse(a.last));
    const top = routes[0];
    const edge = sorted.reduce((sum, row) => sum + (envelopeOf(row)?.edge || 0), 0);
    const cause = deriveCause(sorted, external);
    const deploy = sample.event === "edge_request" ? deployOverlap(sorted, deployments) : null;
    if (deploy) cause.detail = `${plural(deploy.count, "failure")} of ${sorted.length} happened within 2 minutes of ${deploy.kind === "deploy" ? "a deploy" : "an app restart"}${deploy.release ? ` (release ${deploy.release.slice(0, 7)})` : ""}.`;
    const calls = [...requests].flatMap(requestId => externalByRequest.get(requestId as string) || []);
    const tags = [
      { key: "route", label: "Route", ...distribution(sorted.map(row => { const found = publicRoute(row); return found ? `${found.method} ${found.route}`.trim() : row.queue ? `job ${row.queue}` : ""; })) },
      { key: "service", label: "Service", ...distribution(sorted.map(row => row.service)) },
      { key: "release", label: "Release", ...distribution(sorted.map(row => row.release && row.release !== "unknown" ? String(row.release).slice(0, 7) : "")) },
      { key: "repo", label: "Repository", ...distribution(sorted.map(row => validProjectId(row.repoId) ? row.repoId : "")) },
      { key: "viewer", label: "Viewer role", ...distribution(sorted.map(row => row.viewer)) },
      { key: "upstream", label: "Upstream endpoint", ...distribution(calls.map(call => call.upstreamEndpoint ? `${call.upstreamMethod || ""} ${call.upstreamEndpoint}`.trim() : call.upstreamHost || "")) },
      { key: "status", label: "Status", ...distribution(sorted.map(row => statusOf(row) || "")) },
    ].filter(tag => tag.total);
    const lastRelease = sorted.find(row => row.release && row.release !== "unknown")?.release || null;
    return {
      id, title: issueTitle(sample), code: codeOf(sample), errorCode: sample.errorCode || null, errorType: sample.errorType || null,
      status: statusOf(sample) || null, service: sample.service || null, route: top && !top.route.startsWith("job ") ? top.route : null, method: top?.method || sample.method || null,
      queue: sample.queue || null, event: sample.event, severity: sample.severity, module: sample.module || null, frame: firstFrame(sample.errorStack) || null,
      count: sorted.length, requests: requests.size, jobs: jobs.size, edge, internalHops, routeKnown: routes.reduce((sum, route) => sum + route.count, 0), routeCount: routes.length, routes: routes.slice(0, 20),
      repoCount: repos.length, repos: repos.slice(0, 50), userCount: users.length, users: users.slice(0, 50), viewers,
      first: new Date(group.first).toISOString(), last: new Date(group.last).toISOString(),
      firstRelease: firstRow.release && firstRow.release !== "unknown" ? firstRow.release : null, lastRelease,
      newInRelease: mixedReleases && newest && firstRow.release === newest ? newest : null,
      failingNow: end - group.last <= 15 * 60000, deploy,
      trend, cause, tags,
      occurrences: sorted.slice(0, options.occurrences || 100).map(row => occurrence(row, envelopeOf(row))), sample,
    };
  }).sort((a, b) => Number(b.failingNow) - Number(a.failingNow) || Date.parse(b.last) - Date.parse(a.last));
  const repoIds = new Set(issues.flatMap(issue => issue.repos.map(repo => repo.id)));
  const userIds = new Set(issues.flatMap(issue => issue.users.map(user => user.id)));
  const failed = issues.reduce((sum, issue) => sum + issue.count, 0);
  const upstream = issues.filter(issue => ["github", "limit", "storage"].includes(issue.cause.source)).reduce((sum, issue) => sum + issue.count, 0);
  const expectedList = [...expected.values()].sort((a, b) => b.count - a.count);
  return {
    issues,
    expected: { count: expectedList.reduce((sum, entry) => sum + entry.count, 0), groups: expectedList.slice(0, 20) },
    excluded,
    summary: { issues: issues.length, failingNow: issues.filter(issue => issue.failingNow).length, failedRecords: failed,
      repositories: repoIds.size, users: userIds.size, upstreamShare: failed ? Math.round(upstream / failed * 100) : 0 },
  };
}

// ---- Workflow states (Sentry-style: for review, reviewed, ignored, resolved) ----
export type IssueStatus = "reviewed" | "ignored" | "resolved";
export interface IssueStateDoc { fingerprint: string; status: IssueStatus; statusAt: Date | string; by?: string; resolvedRelease?: string | null; countAtIgnore?: number | null; windowAtIgnore?: number | null }
export type IssueTab = "open" | "reviewed" | "ignored" | "resolved";
export const ESCALATION_MIN_EVENTS = 10;
export const ESCALATION_FACTOR = 3;
type BuiltIssue = ReturnType<typeof buildIssues>["issues"][number];
/**
 * Merges stored states into the issues. No state: "open" (For review), with a New
 * badge when the issue started inside the window. A resolved issue seen again after
 * it was resolved regresses to "open"; an ignored one whose hourly rate reached
 * 3x the rate when it was ignored (and at least 10 events) escalates to "open".
 */
export function applyIssueStates<T extends Pick<BuiltIssue, "id" | "count" | "first" | "last"> & { code?: string; service?: unknown }>(issues: T[], docs: IssueStateDoc[], window: { start: string; end: string }, seenBefore?: string[] | null) {
  const known = seenBefore ? new Set(seenBefore) : null;
  const byId = new Map(docs.map(doc => [doc.fingerprint, doc]));
  const start = Date.parse(window.start), end = Date.parse(window.end);
  const hours = Math.max(1 / 60, (end - start) / 3600000);
  const counts: Record<IssueTab, number> = { open: 0, reviewed: 0, ignored: 0, resolved: 0 };
  const merged = issues.map(issue => {
    const doc = byId.get(issue.id);
    const stateAt = doc ? new Date(doc.statusAt).toISOString() : null;
    let state: IssueTab = doc ? doc.status : "open";
    let regressed = false, escalating = false;
    if (doc?.status === "resolved" && Date.parse(issue.last) > Date.parse(stateAt as string)) { regressed = true; state = "open"; }
    if (doc?.status === "ignored") {
      const before = Number(doc.countAtIgnore) || 0;
      const beforeHours = Math.max(1 / 60, (Number(doc.windowAtIgnore) || 1440) / 60);
      if (issue.count >= ESCALATION_MIN_EVENTS && issue.count / hours >= ESCALATION_FACTOR * (before / beforeHours)) { escalating = true; state = "open"; }
    }
    // New: no record of its code and service in the 7 days before the window. Without
    // that baseline, "started inside the window": not seen in its first tenth.
    const isNew = !doc && (known ? !known.has(`${issue.code}|${issue.service || "unknown"}`) : Date.parse(issue.first) > start + (end - start) / 10);
    counts[state]++;
    return { ...issue, state, stateAt, stateBy: doc?.by || null, resolvedRelease: doc?.resolvedRelease || null, regressed, escalating, isNew };
  });
  return { issues: merged, stateCounts: counts };
}
export const ISSUE_FINGERPRINT = /^[a-f0-9]{16,64}$/;
export class InvalidIssueState extends Error {}
const ISSUE_WINDOW_MINUTES: Record<string, number> = { "15m": 15, "1h": 60, "6h": 360, "24h": 1440 };
/** Validated body of PUT /errors/issues/:fingerprint/state and POST /errors/issues/state. */
export function issueStateBody(body: unknown, bulk: boolean) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new InvalidIssueState();
  const value = body as Record<string, unknown>;
  const permitted = ["status", "count", "window", "release", ...(bulk ? ["fingerprints", "counts"] : [])];
  if (Object.keys(value).some(key => !permitted.includes(key))) throw new InvalidIssueState();
  if (!["reviewed", "ignored", "resolved", "open"].includes(value.status as string)) throw new InvalidIssueState();
  if (value.window !== undefined && !Object.hasOwn(ISSUE_WINDOW_MINUTES, value.window as string)) throw new InvalidIssueState();
  const validCount = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= 1e9);
  if (!validCount(value.count)) throw new InvalidIssueState();
  if (value.release !== undefined && value.release !== null && !/^[a-f0-9]{7,40}$/.test(String(value.release))) throw new InvalidIssueState();
  let fingerprints: string[] = [];
  const counts: Record<string, number> = {};
  if (bulk) {
    if (!Array.isArray(value.fingerprints) || !value.fingerprints.length || value.fingerprints.length > 100 || value.fingerprints.some(id => typeof id !== "string" || !ISSUE_FINGERPRINT.test(id))) throw new InvalidIssueState();
    fingerprints = [...new Set(value.fingerprints as string[])];
    if (value.counts !== undefined) {
      if (!value.counts || typeof value.counts !== "object" || Array.isArray(value.counts)) throw new InvalidIssueState();
      for (const [id, n] of Object.entries(value.counts)) { if (!ISSUE_FINGERPRINT.test(id) || !validCount(n)) throw new InvalidIssueState(); counts[id] = n as number; }
    }
  }
  return { status: value.status as IssueStatus | "open", count: value.count as number | undefined, counts, windowMinutes: ISSUE_WINDOW_MINUTES[(value.window as string) || "24h"],
    release: (value.release as string | undefined) || null, fingerprints };
}

export class InvalidIssueQuery extends Error {}
const ISSUE_WINDOWS: Record<string, number> = { "15m": 15, "1h": 60, "6h": 360, "24h": 1440 };
const ISSUE_SERVICES = ["api", "streamer", "worker", "nginx", "mongodb", "redis", "backup"];
/** Validated options for GET /api/admin/errors/issues. Unknown keys are rejected. */
export function issueOptions(query: Record<string, unknown>, now = Date.now()) {
  const permitted = ["window", "service", "repoId", "userId", "source"];
  if (Object.keys(query).some(key => !permitted.includes(key)) || Object.values(query).some(value => typeof value !== "string")) throw new InvalidIssueQuery();
  const window = (query.window as string) || "24h";
  if (!Object.hasOwn(ISSUE_WINDOWS, window)) throw new InvalidIssueQuery();
  const service = (query.service as string) || "";
  if (service && !ISSUE_SERVICES.includes(service)) throw new InvalidIssueQuery();
  const repoId = (query.repoId as string) || "";
  if (repoId && !validProjectId(repoId)) throw new InvalidIssueQuery();
  const userId = (query.userId as string) || "";
  if (userId && !validUserId(userId)) throw new InvalidIssueQuery();
  const source = (query.source as string) || "auto";
  if (!["auto", "history"].includes(source)) throw new InvalidIssueQuery();
  return { window, service, repoId, userId, source, start: new Date(now - ISSUE_WINDOWS[window] * 60000).toISOString(), end: new Date(now).toISOString() };
}
export type IssueQuery = ReturnType<typeof issueOptions>;

/** Keeps only rows that match the validated service, repository and user filters. */
export function filterRows(rows: Row[], query: Pick<IssueQuery, "service" | "repoId" | "userId">) {
  return rows.filter(row => (!query.service || row.service === query.service) && (!query.repoId || row.repoId === query.repoId) && (!query.userId || row.userId === query.userId));
}
