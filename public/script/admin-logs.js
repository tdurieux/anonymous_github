import { nextTick } from "vue";
import { chartTicks, tickIndexes } from "./admin-chart.js";

// Admin › Logs: LogsQL search over central logs (GET /api/admin/logs/query,
// /hits and /facets). Query and time range live in the URL so links are shareable:
//   /admin/logs?q=<LogsQL>&range=1h              relative range
//   /admin/logs?q=<LogsQL>&start=<iso>&end=<iso> absolute range (histogram selection, links from Errors)

export const LOG_RANGES = [["15m", "Last 15 minutes", 15], ["1h", "Last hour", 60], ["6h", "Last 6 hours", 360], ["24h", "Last 24 hours", 1440], ["7d", "Last 7 days", 10080], ["30d", "Last 30 days", 43200]];
export const LOG_PRESETS = [
  ["Errors & warnings", "severity:in(error, warn)"],
  ["Edge 5xx", "service:nginx status:>=500"],
  ["Rate-limited", "status:429"],
  ["Slow requests", "event:request_slow"],
  ["Failed jobs", "event:job_failed"],
  ["Deploys", "event:deployment"],
  ["External calls failing", "event:external_request upstreamStatus:>=400"],
];
export const LOG_FACET_LABELS = { service: "Service", severity: "Severity", event: "Event", status: "Status", route: "Route", errorCode: "Error code", country: "Country",
  uaFamily: "Browser", viaCloudflare: "Via Cloudflare", upstreamHost: "Upstream host", release: "Release" };
const SEVERITIES = ["error", "warn", "info", "debug"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
export const LIVE_CAP = 1000;
const PAGE = 200;

/** A LogsQL exact-match filter for a facet or a field value; `exclude` negates it. */
export function facetFilter(field, value, exclude = false) {
  return `${exclude ? "-" : ""}${field}:="${String(value).replace(/[\\"]/g, c => "\\" + c)}"`;
}
/** Appends a filter to a query, replacing the catch-all "*". */
export function appendFilter(q, filter) {
  const base = String(q || "").trim();
  return !base || base === "*" ? filter : `${base} ${filter}`;
}
/** A row's identity, to drop repeats when live mode re-reads the newest second. */
const rowKey = row => JSON.stringify(row);
/** Time-sort key: ISO timestamps may carry 0–9 fraction digits. */
export const timeKey = value => String(value || "").replace(/(?:\.(\d+))?Z$/, (_m, f = "") => `.${f.padEnd(9, "0")}Z`);

/** The summary column: error code, else the upstream endpoint, else the message. */
export function logSummary(row) {
  if (row.errorCode) return String(row.errorCode) + (row.errorType ? ` · ${row.errorType}` : "");
  if (row.upstreamEndpoint) return `${row.upstreamMethod || ""} ${row.upstreamHost || ""} ${row.upstreamEndpoint}`.replace(/\s+/g, " ").trim();
  if (row.errorType) return String(row.errorType);
  const msg = String(row._msg || "");
  return msg && msg !== row.event ? msg : "";
}

/** Histogram buckets (oldest first), each with a count per severity, from the /hits series. */
export function histogramBuckets(hits, start, end) {
  const step = (Number(hits?.stepSeconds) || 0) * 1000;
  const from = Date.parse(start), to = Date.parse(end);
  if (!step || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return [];
  const first = Math.floor(from / step) * step;
  const count = Math.min(3000, Math.max(1, Math.ceil((to - first) / step)));
  const buckets = Array.from({ length: count }, (_, i) => ({ t: first + i * step, step, total: 0, counts: {} }));
  for (const series of hits.series || []) {
    const severity = SEVERITIES.includes(series.severity) ? series.severity : "other";
    for (const [t, n] of series.points || []) {
      const index = Math.floor((Date.parse(t) - first) / step);
      if (index < 0 || index >= count) continue;
      buckets[index].counts[severity] = (buckets[index].counts[severity] || 0) + n;
      buckets[index].total += n;
    }
  }
  return buckets;
}

const pad = n => String(n).padStart(2, "0");
const fmtTime = (iso, withDate) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || "");
  const ms = String(iso).match(/\.(\d{1,3})/)?.[1]?.padEnd(3, "0") || "000";
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${ms}`;
  return withDate ? `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}` : time;
};

export const logsAdminController = function (state, http, location, interval) {
  state.watch("user.status", () => { if (state.user == null) location.url("/"); });
  if (state.user == null) location.url("/");

  state.logRanges = LOG_RANGES;
  state.logPresets = LOG_PRESETS;
  state.facetLabels = LOG_FACET_LABELS;
  state.logQ = "";
  state.logRange = "1h";
  state.logStart = "";
  state.logEnd = "";
  state.logRows = [];
  state.logState = "idle";
  state.logError = "";
  state.logReason = "";
  state.logTruncated = false;
  state.logHasMore = false;
  state.logLoadingMore = false;
  state.logHits = null;
  state.logFacets = [];
  state.facetState = "idle";
  state.logLive = false;
  state.logSelected = null;
  state.logPreset = "";
  state.logCopy = "";
  state.histFocus = -1;
  // Facets start folded on phones, where they come after the records.
  state.facetDefaultOpen = !window.matchMedia?.("(max-width: 767px)")?.matches;
  state.histDrag = null;
  // The range actually queried: [start, end) of the last run.
  let ran = { q: "", start: "", end: "" };
  let version = 0, liveVersion = 0, disposed = false, liveBusy = false;

  const rangeMinutes = key => LOG_RANGES.find(([k]) => k === key)?.[2] || 60;
  function readUrl() {
    const query = location.search?.() || {};
    state.logQ = typeof query.q === "string" ? query.q.slice(0, 2000) : "";
    state.logRange = LOG_RANGES.some(([k]) => k === query.range) ? query.range : "1h";
    const absolute = ISO.test(query.start || "") && ISO.test(query.end || "") && Date.parse(query.end) > Date.parse(query.start);
    state.logStart = absolute ? query.start : "";
    state.logEnd = absolute ? query.end : "";
  }
  function urlFor() {
    const params = new URLSearchParams();
    if (state.logQ.trim()) params.set("q", state.logQ.trim());
    if (state.logStart) { params.set("start", state.logStart); params.set("end", state.logEnd); }
    else params.set("range", state.logRange);
    return `/admin/logs?${params}`;
  }
  const window_ = () => state.logStart
    ? { start: state.logStart, end: state.logEnd }
    : { start: new Date(Date.now() - rangeMinutes(state.logRange) * 60000).toISOString(), end: new Date(Date.now() + 1).toISOString() };

  state.rangeLabel = () => state.logStart ? `${fmtTime(state.logStart, true)} – ${fmtTime(state.logEnd, true)}` : LOG_RANGES.find(([k]) => k === state.logRange)?.[1] || "";
  state.logTime = (iso, withDate) => fmtTime(iso, withDate);
  state.logSummary = logSummary;
  state.logNumber = n => Number(n || 0).toLocaleString("en-US");
  state.severityOf = row => SEVERITIES.includes(row.severity) ? row.severity : "other";
  state.statusClass = status => Number(status) >= 500 ? "is-error" : Number(status) >= 400 ? "is-warn" : "is-neutral";

  async function run({ push = true } = {}) {
    const current = ++version;
    liveVersion++;
    const { start, end } = window_();
    ran = { q: state.logQ.trim(), start, end };
    if (push) { const target = urlFor(); if (target !== location.url()) location.url(target); }
    state.logState = "loading"; state.logError = ""; state.logReason = ""; state.logSelected = null;
    state.facetState = "loading";
    const params = { q: ran.q, start, end };
    const facets = http.get("/api/admin/logs/facets", { params }).then(response => {
      if (disposed || current !== version) return;
      state.logFacets = response.data?.state === "ready" ? response.data.facets || [] : [];
      state.facetState = response.data?.state || "unavailable";
    }, () => { if (!disposed && current === version) { state.logFacets = []; state.facetState = "unavailable"; } });
    const hits = http.get("/api/admin/logs/hits", { params }).then(response => {
      if (!disposed && current === version) state.logHits = response.data?.state === "ready" ? response.data : null;
    }, () => { if (!disposed && current === version) state.logHits = null; });
    try {
      const response = await http.get("/api/admin/logs/query", { params: { ...params, limit: PAGE } });
      if (disposed || current !== version) return;
      const data = response.data || {};
      state.logState = data.state || "unavailable";
      state.logError = data.error || "";
      state.logReason = data.reason || "";
      state.logRows = Array.isArray(data.rows) ? data.rows : [];
      state.logTruncated = !!data.truncated;
      state.logHasMore = state.logRows.length >= PAGE;
    } catch (error) {
      if (disposed || current !== version) return;
      state.logState = error?.status === 400 ? "invalid_request" : "unavailable";
      state.logRows = [];
    }
    await Promise.all([facets, hits]);
  }
  state.runLogs = () => run();
  state.submitLogs = () => { if (state.logLive && state.logStart) state.logLive = false; run(); };
  state.setRange = key => { state.logRange = key; state.logStart = ""; state.logEnd = ""; run(); };
  state.clearAbsolute = () => { state.logStart = ""; state.logEnd = ""; run(); };
  state.applyPreset = () => {
    const preset = LOG_PRESETS.find(([label]) => label === state.logPreset);
    if (preset) { state.logQ = preset[1]; run(); }
    state.logPreset = "";
  };
  state.setQuery = (q, range) => {
    state.logQ = q;
    if (range) { state.logRange = range; state.logStart = ""; state.logEnd = ""; }
    run();
  };
  state.facetClick = (event, field, value) => {
    state.logQ = appendFilter(state.logQ, facetFilter(field, value, event.altKey || event.shiftKey));
    run();
  };
  state.facetExclude = (field, value) => { state.logQ = appendFilter(state.logQ, facetFilter(field, value, true)); run(); };
  state.facetTotal = facet => facet.values.reduce((sum, value) => sum + value.hits, 0);
  state.facetWidth = (facet, value) => Math.max(2, Math.round(value.hits / Math.max(1, facet.values[0]?.hits || 1) * 100));

  // ---- Pagination and live tail -----------------------------------------
  state.loadMore = async () => {
    const last = state.logRows.at(-1);
    if (!last || state.logLoadingMore) return;
    const current = version;
    state.logLoadingMore = true;
    try {
      const response = await http.get("/api/admin/logs/query", { params: { q: ran.q, start: ran.start, end: last._time, limit: PAGE } });
      if (disposed || current !== version) return;
      const rows = response.data?.state === "ready" ? response.data.rows || [] : [];
      const seen = new Set(state.logRows.map(rowKey));
      state.logRows = [...state.logRows, ...rows.filter(row => !seen.has(rowKey(row)))];
      state.logHasMore = rows.length >= PAGE;
    } catch { /* The button stays; a retry is one click. */ }
    finally { if (!disposed && current === version) state.logLoadingMore = false; }
  };
  async function tail() {
    if (!state.logLive || liveBusy || state.logState !== "ready" || document.visibilityState === "hidden") return;
    const newest = state.logRows[0]?._time || ran.start;
    const current = liveVersion;
    liveBusy = true;
    try {
      const end = new Date(Date.now() + 1).toISOString();
      if (Date.parse(end) <= Date.parse(newest)) return;
      const response = await http.get("/api/admin/logs/query", { params: { q: ran.q, start: newest, end, limit: PAGE } });
      if (disposed || current !== liveVersion || response.data?.state !== "ready") return;
      const seen = new Set(state.logRows.slice(0, 200).map(rowKey));
      const fresh = (response.data.rows || []).filter(row => !seen.has(rowKey(row)));
      if (fresh.length) {
        state.logRows = [...fresh, ...state.logRows].slice(0, LIVE_CAP);
        state.logHasMore = state.logHasMore || state.logRows.length >= LIVE_CAP;
      }
      ran.end = end;
    } catch { /* The next tick retries. */ }
    finally { liveBusy = false; }
  }
  state.toggleLive = () => {
    state.logLive = !state.logLive;
    if (state.logLive && state.logStart) { state.logStart = ""; state.logEnd = ""; run(); }
  };
  const poll = interval(() => { tail(); }, 5000);

  // ---- Histogram ----------------------------------------------------------
  state.buckets = () => histogramBuckets(state.logHits, ran.start, ran.end);
  state.histTicks = () => chartTicks(Math.max(1, ...state.buckets().map(bucket => bucket.total)));
  state.bucketMax = () => state.histTicks().at(-1);
  state.histSegments = bucket => ["error", "warn", "info", "debug", "other"].filter(key => bucket.counts[key]).map(key => ({ key, height: bucket.counts[key] / state.bucketMax() * 100 }));
  state.bucketLabel = bucket => `${fmtTime(new Date(bucket.t).toISOString(), true)}: ${state.logNumber(bucket.total)} records` +
    ["error", "warn"].filter(key => bucket.counts[key]).map(key => `, ${state.logNumber(bucket.counts[key])} ${key === "warn" ? "warnings" : "errors"}`).join("");
  state.histTotal = () => state.buckets().reduce((sum, bucket) => sum + bucket.total, 0);
  state.histAxis = () => {
    const buckets = state.buckets();
    if (!buckets.length) return [];
    const withDate = buckets.at(-1).t - buckets[0].t > 86400000;
    return tickIndexes(buckets.length, 5).map(i => ({ at: i / Math.max(1, buckets.length - 1) * 100, label: fmtTime(new Date(buckets[i].t).toISOString(), withDate).replace(/\.\d{3}$/, "").replace(/:\d{2}$/, "") }));
  };
  function narrow(from, to) {
    const buckets = state.buckets();
    const a = buckets[Math.min(from, to)], b = buckets[Math.max(from, to)];
    if (!a || !b) return;
    state.logLive = false;
    state.logStart = new Date(a.t).toISOString();
    state.logEnd = new Date(Math.min(b.t + b.step, Date.now() + 1)).toISOString();
    run();
  }
  state.histDown = (event, index) => { if (event.button === 0) { event.preventDefault(); state.histDrag = { from: index, to: index }; } };
  state.histEnter = index => { if (state.histDrag) state.histDrag = { ...state.histDrag, to: index }; };
  state.histUp = () => { const drag = state.histDrag; state.histDrag = null; if (drag) narrow(drag.from, drag.to); };
  state.histInDrag = index => !!state.histDrag && index >= Math.min(state.histDrag.from, state.histDrag.to) && index <= Math.max(state.histDrag.from, state.histDrag.to);
  state.histKey = (event, index) => {
    const count = state.buckets().length;
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: count - 1 }[event.key];
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); narrow(index, index); return; }
    if (next === undefined) return;
    event.preventDefault();
    state.histFocus = Math.min(count - 1, Math.max(0, next));
    nextTick(() => document.querySelector(`[data-bucket="${state.histFocus}"]`)?.focus());
  };
  state.histTabIndex = index => index === (state.histFocus >= 0 ? state.histFocus : state.buckets().length - 1) ? 0 : -1;
  const release = () => { if (state.histDrag) state.histDrag = null; };
  document.addEventListener("pointerup", release);

  // ---- Details panel --------------------------------------------------------
  state.selectRow = row => { state.logSelected = state.logSelected === row ? null : row; if (state.logSelected) nextTick(() => document.getElementById("logs-details-title")?.focus()); };
  state.closeDetails = () => {
    const row = state.logSelected;
    state.logSelected = null;
    nextTick(() => document.querySelector(`[data-log-row="${state.logRows.indexOf(row)}"]`)?.focus());
  };
  state.rowFields = row => Object.keys(row || {}).sort((a, b) => (a.startsWith("_") ? 0 : 1) - (b.startsWith("_") ? 0 : 1) || a.localeCompare(b)).map(key => [key, String(row[key])]);
  state.rowActions = row => [
    row?.requestId && ["Trace request", facetFilter("requestId", row.requestId), "24h"],
    row?.jobId && ["Same job", facetFilter("jobId", row.jobId), "24h"],
    row?.visitor && ["Same visitor today", facetFilter("visitor", row.visitor), "24h"],
    row?.repoId && ["Same repo", facetFilter("repoId", row.repoId), "24h"],
  ].filter(Boolean);
  state.copyLogValue = async (value, label) => {
    try { await navigator.clipboard.writeText(String(value)); state.logCopy = `${label} copied.`; }
    catch { state.logCopy = "Copy is not available in this browser. Select the text instead."; }
  };
  state.stateMessage = () => ({
    unavailable: state.logReason === "disabled" ? "Central logs are not configured on this server (ADMIN_LOG_URL is not set)."
      : state.logReason === "timeout" ? "Central logs took more than 10 seconds to answer. Narrow the time range or the query."
        : "Central logs did not answer. Retry in a moment.",
    busy: "Central logs are busy with other admin queries. Retry in a moment.",
    invalid_request: "This search could not be sent: check the time range, and keep the query under 2,000 characters on one line.",
  })[state.logState] || "";

  state.on("routeUpdate", () => {
    const before = urlFor();
    readUrl();
    if (urlFor() !== before) run({ push: false });
  });
  readUrl();
  run({ push: false });
  state.on("dispose", () => { disposed = true; version++; liveVersion++; interval.cancel(poll); document.removeEventListener("pointerup", release); });
};
