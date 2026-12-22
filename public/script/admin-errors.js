import { nextTick } from "vue";
import { adminTo } from "./admin-links.js";

// Admin › Errors: one list of issues built server-side (GET /api/admin/errors/issues)
// from central logs, or from the Redis history when central logs do not answer.
// The page has three views in one route, driven by the URL query so they are
// deep-linkable and the browser Back button works:
//   /admin/errors                         the issue list
//   /admin/errors?issue=<id>              one issue
//   /admin/errors?issue=<id>&occurrence=n one occurrence (request view)

export const WINDOW_LABELS = { "15m": "last 15 min", "1h": "last hour", "6h": "last 6 h", "24h": "last 24 h" };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const REPO_ID = /^[A-Za-z0-9_-]{3,200}$/;
const USER_ID = /^[a-f0-9]{24}$/;
const SIGNED_IN = { owner: "Owner", coauthor: "Co-author", admin: "Admin" };

/** Splits the search box into server filters (repo:<id>, user:<id>) and free text. */
export function parseIssueSearch(text) {
  const out = { repoId: "", userId: "", free: "", invalid: "" };
  const rest = [];
  for (const token of String(text || "").trim().split(/\s+/).filter(Boolean)) {
    const match = token.match(/^(repo|user):(.*)$/i);
    if (!match) { rest.push(token); continue; }
    const value = match[2];
    if (match[1].toLowerCase() === "repo" && REPO_ID.test(value)) out.repoId = value;
    else if (match[1].toLowerCase() === "user" && USER_ID.test(value)) out.userId = value;
    else out.invalid = token;
  }
  out.free = rest.join(" ").toLowerCase();
  return out;
}

// Status tabs (Sentry: For review, Reviewed, Ignored, Resolved). Regressed and
// escalating issues are back in "For review" (state "open").
export const ISSUE_TABS = [["open", "For review"], ["reviewed", "Reviewed"], ["ignored", "Ignored"], ["resolved", "Resolved"]];
export const CAUSE_FILTERS = [["github", "GitHub", ["github", "limit"]], ["storage", "Storage", ["storage"]], ["code", "Our code", ["code"]],
  ["configuration", "Configuration", ["configuration"]], ["network", "Network or proxy", ["network"]], ["unknown", "Unknown", ["unknown"]]];
export const ISSUE_SORTS = [["last", "Last seen"], ["first", "First seen"], ["events", "Events"], ["impact", "Impact"]];
const STATE_VERBS = { reviewed: "marked reviewed", resolved: "resolved", ignored: "ignored", open: "reopened" };

/** Sorts issues for the list: last seen (default), first seen, events, or impact (repositories + users). */
export function sortIssues(issues, sort) {
  const key = {
    first: issue => Date.parse(issue.first) || 0,
    events: issue => issue.count || 0,
    impact: issue => (issue.repoCount || 0) + (issue.userCount || 0),
  }[sort];
  const last = issue => Date.parse(issue.last) || 0;
  return issues.slice().sort((a, b) => (key ? key(b) - key(a) : 0) || last(b) - last(a));
}

/** The issue's "culprit" line: status, code, service, the public route and the first stack frame. */
export function issueCulprit(issue) {
  if (!issue) return [];
  const route = issue.route ? `${issue.method ? issue.method + " " : ""}${issue.route}` : issue.queue ? `job ${issue.queue}` : issue.internalHops ? "internal streamer hop" : "";
  return [issue.code, issue.service, route, issue.frame].filter(Boolean);
}

/** LogsQL that finds an issue's records in Admin › Logs. Values are quoted for LogsQL. */
export function logsQuote(value) { return `"${String(value).replace(/[\\"]/g, c => "\\" + c)}"`; }
export function issueLogsQuery(issue) {
  if (!issue) return "*";
  if (issue.event === "edge_request") return `service:="nginx" event:="edge_request" status:=${logsQuote(issue.status || "")}`;
  const parts = [];
  if (issue.errorCode) parts.push(`errorCode:=${logsQuote(issue.errorCode)}`);
  else if (issue.errorType) parts.push(`errorType:=${logsQuote(issue.errorType)}`);
  else if (issue.event && issue.event !== "application_log") parts.push(`event:=${logsQuote(issue.event)}`);
  else parts.push(issue.severity === "warn" ? "severity:=warn" : "severity:=error");
  if (issue.service) parts.push(`service:=${logsQuote(issue.service)}`);
  if (!issue.errorCode && !issue.errorType && issue.module) parts.push(`module:=${logsQuote(issue.module)}`);
  return parts.join(" ");
}
/** /admin/logs link for a query between two times (each padded by a minute). */
export function logsHref(q, from, to) {
  const start = Date.parse(from), end = Date.parse(to || from);
  const params = new URLSearchParams({ q });
  if (Number.isFinite(start) && Number.isFinite(end)) {
    params.set("start", new Date(start - 60000).toISOString());
    params.set("end", new Date(Math.min(Date.now(), end + 60000) + 1).toISOString());
  }
  return `/admin/logs?${params}`;
}

export function issueMatches(issue, free) {
  if (!free) return true;
  const hay = [issue.title, issue.code, issue.service, issue.route, issue.method, issue.queue, issue.status, issue.frame, issue.cause?.label, issue.cause?.summary]
    .filter(value => value !== null && value !== undefined).join(" ").toLowerCase();
  return free.split(" ").every(word => hay.includes(word));
}

const statusOf = event => Number(event?.status || event?.httpStatus) || 0;
const time = value => Date.parse(value);
const isExternal = event => event?.event === "external_request";
const DATA = new Set(["mongodb", "redis"]);

const EVENT_LABELS = { edge_request: "edge request · nginx", request_completed: "request completed", application_log: "", job_failed: "job failed" };
/** A timeline step's name: its error code, else its event, else what kind of log line it is. */
export function stepLabel(event) {
  if (event.errorCode) return String(event.errorCode);
  if (event.errorType) return String(event.errorType);
  const named = EVENT_LABELS[event.event];
  if (named) return named;
  if (event.event && named === undefined) return String(event.event).replace(/_/g, " ");
  const word = event.severity === "warn" ? "warning" : event.severity === "error" ? "error" : "log";
  const module = event.module && !["application", "route", "requests"].includes(event.module) ? ` · ${event.module}` : "";
  return `${word}${module}`;
}

/** Rows for the request waterfall: one per recorded event, positioned by timestamp and duration. */
export function waterfall(events, issue) {
  const rows = (events || []).filter(event => Number.isFinite(time(event.timestamp))).map((event, index) => {
    const end = time(event.timestamp);
    const ms = Number(event.ms);
    const start = Number.isFinite(ms) && ms >= 0 ? end - ms : end;
    const external = isExternal(event);
    const host = String(event.upstreamHost || "");
    const kind = external ? "external" : DATA.has(event.service) ? "data" : event.service === "nginx" ? "edge" : "app";
    const label = external ? `external request · ${[event.upstreamMethod, host || "unknown host"].filter(Boolean).join(" ")}` : stepLabel(event);
    const internal = event.service === "streamer" && event.route === "/api";
    const sub = external ? (event.upstreamEndpoint || "endpoint not recorded")
      : [event.service, internal ? "internal hop from the API" : event.route ? `${event.method ? event.method + " " : ""}${event.route}` : event.queue ? "job " + event.queue : ""].filter(Boolean).join(" · ");
    const status = external ? Number(event.upstreamStatus) || event.errorCode || "" : statusOf(event) || "";
    const failed = external ? Number(event.upstreamStatus) >= 400 || !!event.errorCode : statusOf(event) >= 500 || event.severity === "error";
    const failure = !external && !!issue && !["edge_request", "request_completed"].includes(event.event) &&
      ((issue.errorCode && event.errorCode === issue.errorCode) || (!issue.errorCode && issue.errorType && event.errorType === issue.errorType));
    return { key: index, event, start, end, ms: Number.isFinite(ms) ? ms : null, kind, label, sub, status, failed, failure };
  });
  if (!rows.length) return { rows, span: 0 };
  // Start order; at equal starts the enclosing (longer) step first.
  rows.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  rows.forEach((row, index) => { row.key = index; });
  const min = Math.min(...rows.map(row => row.start)), max = Math.max(...rows.map(row => row.end));
  const span = Math.max(1, max - min);
  for (const row of rows) {
    row.left = ((row.start - min) / span) * 100;
    row.width = Math.max(0.6, ((row.end - row.start) / span) * 100);
    if (row.left + row.width > 100) row.left = Math.max(0, 100 - row.width);
    row.offset = Math.round(row.start - min);
  }
  if (!rows.some(row => row.failure)) {
    const last = [...rows].reverse().find(row => row.failed && row.kind === "app");
    if (last) last.failure = true;
  }
  return { rows, span: Math.round(span) };
}

/** Role-only chip for the request header: the owner is already linked beside it. */
export function viewerChip(viewer) {
  if (!viewer) return "";
  if (viewer === "anonymous") return "Viewer not signed in";
  if (viewer === "visitor") return "Viewer: signed-in visitor";
  return `Viewer: ${(SIGNED_IN[viewer] || viewer).toLowerCase()}`;
}

/** Plain-language viewer label for #991's viewer field. */
export function viewerLabel(viewer) {
  if (!viewer) return "";
  if (SIGNED_IN[viewer]) return `Signed in as ${SIGNED_IN[viewer].toLowerCase()}`;
  if (viewer === "visitor") return "Signed-in visitor (no role on the repository)";
  return "Viewer not signed in";
}

const relTime = (iso, now = Date.now()) => {
  const t = time(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
};
const clock = (iso, seconds = false) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hour12: false });
};
const dayTime = iso => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date().toDateString() === d.toDateString();
  return (today ? "Today " : d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " · ") + clock(iso, true);
};
// Fills the fields the page reads, so a partial or unexpected answer renders as empty.
export function normalizeIssues(data) {
  const value = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return { source: "central", window: "24h", filters: {}, names: { repos: {}, users: {} }, captured: 0, ...value,
    issues: Array.isArray(value.issues) ? value.issues : [],
    expected: { count: 0, groups: [], ...(value.expected || {}) }, excluded: { slow: 0, interrupted: 0, ...(value.excluded || {}) },
    summary: { issues: 0, failingNow: 0, failedRecords: 0, repositories: 0, users: 0, upstreamShare: 0, ...(value.summary || {}) } };
}
const fmtNumber = n => Number(n || 0).toLocaleString("en-US");

// Shared by the Errors page and the repository/user admin pages.
function installFormatters(state) {
  state.errRelTime = iso => relTime(iso);
  state.errClock = (iso, seconds) => clock(iso, seconds);
  state.errDayTime = iso => dayTime(iso);
  state.errNumber = fmtNumber;
  state.errPlural = (n, word, many) => `${fmtNumber(n)} ${n === 1 ? word : (many || word + "s")}`;
  state.errStatusClass = status => Number(status) >= 500 ? "is-error" : Number(status) >= 400 ? "is-warn" : "is-neutral";
  state.errIssueHref = (id, extra = "") => `/admin/errors?issue=${encodeURIComponent(id)}${extra}`;
  state.errRepoHref = adminTo.repo;
  // Log records carry the internal _id; the admin user page takes it as "id:<_id>".
  state.errUserHref = adminTo.userId;
  // An issue's trend has equal buckets over the window it was read for.
  state.trendRows = issue => {
    const from = Date.parse(state.issueData?.start), to = Date.parse(state.issueData?.end), trend = issue?.trend || [];
    const at = i => clock(new Date(from + (to - from) * i / trend.length).toISOString());
    return trend.map((n, i) => ({ label: Number.isFinite(from) && Number.isFinite(to) ? `${at(i)} – ${at(i + 1)}` : "", tick: Number.isFinite(from) && Number.isFinite(to) ? at(i) : "", values: { n } }));
  };
  state.errTrendMax = trend => Math.max(1, ...(trend || [0]));
  state.viewerLabel = viewerLabel;
  state.viewerChip = viewerChip;
}

/**
 * Errors for one repository or user, shown on the admin Repositories (filtered to
 * one repository) and User pages. `filter()` returns { repoId } or { userId } or null.
 */
export function installEntityErrors(state, http, filter, { onScopeDispose } = {}) {
  installFormatters(state);
  state.entityErrors = { loading: false, failed: false, data: null, key: "" };
  let version = 0, disposed = false;
  state.loadEntityErrors = async (force = false) => {
    const params = filter();
    const key = params ? JSON.stringify(params) : "";
    if (!force && key === state.entityErrors.key) return;
    const current = ++version;
    state.entityErrors = { loading: !!params, failed: false, data: null, key };
    if (!params) return;
    try {
      const response = await http.get("/api/admin/errors/issues", { params: { window: "24h", ...params } });
      if (disposed || current !== version) return;
      state.entityErrors = { loading: false, failed: false, data: normalizeIssues(response.data), key };
    } catch {
      if (!disposed && current === version) state.entityErrors = { loading: false, failed: true, data: null, key };
    }
  };
  // Issues for this entity, the expected ones last and marked.
  state.entityIssues = () => state.entityErrors.data?.issues || [];
  state.entityFailingNow = () => state.entityIssues().filter(issue => issue.failingNow);
  state.entityExpected = () => state.entityErrors.data?.expected?.groups || [];
  const dispose = () => { disposed = true; version++; };
  if (onScopeDispose) onScopeDispose(dispose); else state.on?.("dispose", dispose);
}

export const errorsAdminController = function (state, http, location, interval) {
  state.watch("user.status", () => { if (state.user == null) location.url("/"); });
  if (state.user == null) location.url("/");
  installFormatters(state);

  let version = 0, traceVersion = 0, statsVersion = 0, disposed = false;
  let lastIssueId = null, lastOccurrence = null;
  state.issueData = null;
  state.issueLoading = true;
  state.issueFailure = "";
  state.issueFilters = { window: "24h", service: "", source: "auto" };
  // ?q= pre-fills the search, so repository and user pages can link here filtered.
  const initialQuery = location.search?.() || {};
  state.issueSearch = typeof initialQuery.q === "string" ? initialQuery.q.slice(0, 200) : "";
  state.errView = "list";
  state.selectedIssue = null;
  state.missingIssue = "";
  state.showAllOccurrences = false;
  state.occurrenceIndex = -1;
  state.requestTab = "timeline";
  state.trace = null;
  state.traceLoading = false;
  state.expandedSteps = {};
  state.copyStatus = "";
  state.settingsOpen = false;
  state.telemetry = null;
  state.telemetryState = "idle";
  state.stats = null;
  state.statsState = "idle";
  state.redisCollecting = null;
  state.windowLabels = WINDOW_LABELS;

  state.issueTabs = ISSUE_TABS;
  state.causeFilters = CAUSE_FILTERS;
  state.issueSorts = ISSUE_SORTS;
  state.issueTab = ISSUE_TABS.some(([key]) => key === initialQuery.status) ? initialQuery.status : "open";
  state.issueSort = "last";
  state.causeFilter = "";
  state.selectedIssues = {};
  state.stateBusy = false;
  state.eventPage = 0;
  state.EVENT_PAGE = 10;
  state.issueCulprit = issueCulprit;

  const searchFilters = () => parseIssueSearch(state.issueSearch);
  state.searchFilters = searchFilters;
  // Search and cause apply to every tab; the tab counts follow them.
  state.filteredIssues = () => {
    const { free } = searchFilters();
    const sources = CAUSE_FILTERS.find(([key]) => key === state.causeFilter)?.[2];
    return (state.issueData?.issues || []).filter(issue => issueMatches(issue, free) && (!sources || sources.includes(issue.cause?.source)));
  };
  state.tabCount = tab => state.filteredIssues().filter(issue => (issue.state || "open") === tab).length;
  state.visibleIssues = () => sortIssues(state.filteredIssues().filter(issue => (issue.state || "open") === state.issueTab), state.issueSort);
  state.selectTab = tab => { state.issueTab = tab; state.selectedIssues = {}; };
  state.tabEmptyText = () => ({ open: "Nothing to review", reviewed: "No reviewed issue", ignored: "No ignored issue", resolved: "No resolved issue" })[state.issueTab] + ` in the ${WINDOW_LABELS[state.issueData?.window] || "window"}.`;
  state.issueTabKey = (event, tab) => {
    const keys = ISSUE_TABS.map(([key]) => key);
    const index = keys.indexOf(tab);
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: keys.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const key = keys[(next + keys.length) % keys.length];
    state.selectTab(key);
    nextTick(() => document.getElementById("errs-status-" + key)?.focus());
  };
  // ---- Selection and workflow actions ------------------------------------
  state.selectedIds = () => state.visibleIssues().filter(issue => state.selectedIssues[issue.id]).map(issue => issue.id);
  state.toggleIssue = id => { state.selectedIssues = { ...state.selectedIssues, [id]: !state.selectedIssues[id] }; };
  state.allSelected = () => { const visible = state.visibleIssues(); return visible.length > 0 && visible.every(issue => state.selectedIssues[issue.id]); };
  state.toggleAllIssues = () => {
    const all = !state.allSelected();
    state.selectedIssues = all ? Object.fromEntries(state.visibleIssues().map(issue => [issue.id, true])) : {};
  };
  state.clearSelection = () => { state.selectedIssues = {}; };
  state.stateLabel = issue => issue?.regressed ? "Regressed" : issue?.escalating ? "Escalating" : ({ open: "For review", reviewed: "Reviewed", ignored: "Ignored", resolved: "Resolved" })[issue?.state || "open"];
  state.stateClass = issue => issue?.regressed || issue?.escalating ? "is-alert" : "is-" + (issue?.state || "open");
  state.setIssueState = async (ids, status) => {
    const issues = (state.issueData?.issues || []).filter(issue => ids.includes(issue.id));
    if (!issues.length || state.stateBusy) return;
    state.stateBusy = true;
    const window = state.issueData?.window || "24h";
    const release = issues.length === 1 ? issues[0].lastRelease || undefined : undefined;
    try {
      const response = issues.length === 1
        ? await http.put(`/api/admin/errors/issues/${encodeURIComponent(issues[0].id)}/state`, { status, window, count: issues[0].count, ...(release ? { release } : {}) })
        : await http.post("/api/admin/errors/issues/state", { status, window, fingerprints: issues.map(issue => issue.id), counts: Object.fromEntries(issues.map(issue => [issue.id, issue.count])) });
      if (disposed) return;
      const statusAt = response.data?.statusAt || null;
      for (const issue of issues) Object.assign(issue, { state: status, stateAt: statusAt, regressed: false, escalating: false, isNew: false, resolvedRelease: status === "resolved" ? release || null : null });
      state.issueData = { ...state.issueData, issues: [...state.issueData.issues] };
      if (state.selectedIssue && ids.includes(state.selectedIssue.id)) state.selectedIssue = issues.find(issue => issue.id === state.selectedIssue.id);
      state.selectedIssues = {};
      state.copyStatus = `${issues.length === 1 ? "Issue" : `${issues.length} issues`} ${STATE_VERBS[status]}.`;
    } catch (error) {
      if (!disposed) state.copyStatus = error?.status === 503 ? "Issue states are unavailable: the database is not connected." : "Could not change the issue state. Retry.";
    } finally { if (!disposed) state.stateBusy = false; }
  };
  state.bulkState = status => state.setIssueState(state.selectedIds(), status);
  state.issueLogsHref = issue => logsHref(issueLogsQuery(issue), issue?.first, issue?.last);
  state.requestLogsHref = () => {
    const o = state.currentOccurrence();
    if (!o) return "/admin/logs";
    const id = UUID.test(o.requestId || "") ? ["requestId", o.requestId] : UUID.test(o.jobId || "") ? ["jobId", o.jobId] : null;
    const at = Date.parse(o.timestamp);
    return logsHref(id ? `${id[0]}:=${logsQuote(id[1])}` : issueLogsQuery(state.selectedIssue), new Date(at - 15 * 60000).toISOString(), new Date(at + 15 * 60000).toISOString());
  };
  state.tagWidth = (tag, value) => Math.max(2, Math.round(value.count / Math.max(1, tag.total) * 100));
  state.tagPercent = (tag, value) => { const p = value.count / Math.max(1, tag.total) * 100; return p >= 1 ? Math.round(p) + "%" : "<1%"; };
  state.eventPageItems = () => (state.selectedIssue?.occurrences || []).slice(state.eventPage * state.EVENT_PAGE, (state.eventPage + 1) * state.EVENT_PAGE);
  state.eventPages = () => Math.max(1, Math.ceil((state.selectedIssue?.occurrences?.length || 0) / state.EVENT_PAGE));
  state.setEventPage = page => { state.eventPage = Math.min(state.eventPages() - 1, Math.max(0, page)); };
  state.occurrenceRoute = o => {
    if (!o) return "";
    if (o.publicRoute) return `${o.publicMethod || o.method || ""} ${o.publicRoute}`.trim();
    if (o.service === "streamer" && o.route === "/api") return "";
    return o.route ? `${o.method || ""} ${o.route}`.trim() : "";
  };
  state.sourceShort = () => !state.issueData ? "Data source" : state.issueData.source === "central" ? "Central logs" : "Redis history";
  state.sourceLine = () => {
    const data = state.issueData;
    if (!data) return "";
    const from = data.source === "central" ? "From central logs" : "From application history (Redis)";
    return `${from} · ${WINDOW_LABELS[data.window] || data.window}`;
  };
  state.sourceNote = () => {
    const data = state.issueData;
    if (!data) return "";
    if (data.source === "history" && data.centralState === "skipped") return "Central logs are not used while this switch is on.";
    if (data.source === "history") return ({ disabled: "Central logs are not configured.", unreachable: "Central logs did not answer.", busy: "Central logs are busy.", misconfigured: "Central log configuration is invalid." })[data.centralState] || "";
    if (data.faultLimitReached) return "Showing the newest 2,000 failures: older issues in this window may be missing. Narrow the window or filter by service.";
    if (data.state === "partial") return "Partial: a record limit or an invalid record reduced coverage.";
    return "";
  };
  state.ownerOf = repoId => state.issueData?.names?.repos?.[repoId] || state.entityErrors?.data?.names?.repos?.[repoId] || null;
  state.userName = userId => state.issueData?.names?.users?.[userId] || null;

  async function load({ quiet = false } = {}) {
    const current = ++version;
    const search = searchFilters();
    const params = { window: state.issueFilters.window };
    if (state.issueFilters.service) params.service = state.issueFilters.service;
    if (state.issueFilters.source === "history") params.source = "history";
    if (search.repoId) params.repoId = search.repoId;
    if (search.userId) params.userId = search.userId;
    if (!quiet) state.issueLoading = true;
    state.issueFailure = "";
    try {
      const response = await http.get("/api/admin/errors/issues", { params });
      if (disposed || current !== version) return;
      state.issueData = normalizeIssues(response.data);
      state.redisCollecting = response.data?.redisCollecting !== false;
      state.issueLoading = false;
      syncFromRoute(false);
    } catch (error) {
      if (disposed || current !== version) return;
      state.issueFailure = error?.status === 400 ? "These filters are not valid. Check repo: and user: values." : "Could not load errors. Check the connection and retry.";
    } finally { if (!disposed && current === version) state.issueLoading = false; }
  }
  state.refreshIssues = () => load();
  let serverKey = "";
  const serverFilterKey = () => { const s = searchFilters(); return [state.issueFilters.window, state.issueFilters.service, state.issueFilters.source, s.repoId, s.userId].join("|"); };
  state.applyFilters = () => { const key = serverFilterKey(); if (key !== serverKey) { serverKey = key; load(); } };
  serverKey = serverFilterKey();
  state.setSource = source => { state.issueFilters.source = source; state.applyFilters(); };
  state.watch("issueFilters.window", () => state.applyFilters(), false, false);
  state.watch("issueFilters.service", () => state.applyFilters(), false, false);
  // repo:<id> and user:<id> are server filters; free text filters the loaded issues.
  let searchTimer = null;
  state.watch("issueSearch", () => { window.clearTimeout(searchTimer); searchTimer = window.setTimeout(() => { if (!disposed) state.applyFilters(); }, 300); }, false, false);

  // ---- Views and routing -------------------------------------------------
  const query = () => location.search?.() || {};
  function syncFromRoute(moveFocus = true) {
    const q = query();
    const issueId = typeof q.issue === "string" ? q.issue : "";
    if (!issueId) {
      const was = state.errView;
      state.errView = "list"; state.selectedIssue = null; state.occurrenceIndex = -1; state.missingIssue = "";
      clearTrace();
      if (moveFocus && was !== "list") focusRow();
      return;
    }
    const issue = (state.issueData?.issues || []).find(item => item.id === issueId) || null;
    if (issue?.id !== state.selectedIssue?.id) { state.showAllOccurrences = false; state.eventPage = 0; }
    state.selectedIssue = issue;
    state.missingIssue = issue || state.issueLoading ? "" : issueId;
    const index = Number.parseInt(q.occurrence, 10);
    const occurrence = issue && Number.isInteger(index) && index >= 0 && index < issue.occurrences.length ? index : -1;
    const view = occurrence >= 0 ? "request" : "issue";
    const changed = view !== state.errView || issueId !== lastIssueId || occurrence !== state.occurrenceIndex;
    state.errView = view;
    lastIssueId = issueId;
    if (occurrence !== state.occurrenceIndex) { state.occurrenceIndex = occurrence; state.expandedSteps = {}; state.fieldsRecord = null; if (occurrence >= 0) loadTrace(); else clearTrace(); }
    if (view === "request" && ["timeline", "request", "exception", "fields"].includes(q.tab)) state.requestTab = q.tab;
    if (moveFocus && changed) focusHeading();
  }
  async function focusHeading() {
    await nextTick();
    if (disposed) return;
    const heading = document.getElementById("errs-detail-title");
    heading?.focus({ preventScroll: true });
    const view = document.querySelector(".app-view");
    if (view) view.scrollTop = 0;
  }
  async function focusRow() {
    await nextTick();
    if (disposed) return;
    const link = lastIssueId && document.querySelector(`[data-issue-link="${lastIssueId}"]`);
    if (link) { link.focus({ preventScroll: true }); link.scrollIntoView?.({ block: "nearest" }); }
    else document.getElementById("errs-search")?.focus();
  }
  state.on("routeUpdate", () => {
    // Another link into this page (jump search, a repository or user page) can bring a new search.
    const q = query();
    if (typeof q.q === "string" && q.q !== state.issueSearch) state.issueSearch = q.q.slice(0, 200);
    syncFromRoute(true);
  });
  state.currentOccurrence = () => state.selectedIssue?.occurrences?.[state.occurrenceIndex] || null;
  state.occurrenceHref = index => state.errIssueHref(state.selectedIssue?.id || "", `&occurrence=${index}`);
  state.openOccurrence = index => { if (state.selectedIssue) { lastOccurrence = index; location.url(state.occurrenceHref(index)); } };
  state.lastOccurrence = () => lastOccurrence;

  // ---- Request view ------------------------------------------------------
  function clearTrace() { traceVersion++; state.trace = null; state.traceLoading = false; }
  async function loadTrace() {
    const occurrence = state.currentOccurrence();
    clearTrace();
    const kind = UUID.test(occurrence?.requestId || "") ? "requestId" : UUID.test(occurrence?.jobId || "") ? "jobId" : "";
    if (!kind || state.issueData?.source !== "central") return;
    const current = traceVersion;
    state.traceLoading = true;
    try {
      const response = await http.get("/api/admin/errors/correlation", { params: { kind, id: occurrence[kind], window: state.issueData?.window || "24h" } });
      if (!disposed && current === traceVersion) state.trace = response.data;
    } catch {
      if (!disposed && current === traceVersion) state.trace = { state: "unreachable", events: [] };
    } finally { if (!disposed && current === traceVersion) state.traceLoading = false; }
  }
  state.traceKind = () => {
    const occurrence = state.currentOccurrence();
    return UUID.test(occurrence?.requestId || "") ? "request" : UUID.test(occurrence?.jobId || "") ? "job" : "";
  };
  state.waterfall = () => waterfall(state.trace?.events?.length ? state.trace.events : [state.occurrenceRecord()].filter(Boolean), state.selectedIssue);
  // The fullest record of this occurrence: the matching trace event, else the occurrence projection.
  state.occurrenceRecord = () => {
    const occurrence = state.currentOccurrence();
    if (!occurrence) return null;
    const issue = state.selectedIssue;
    const events = state.trace?.events || [];
    const match = events.find(event => event.timestamp === occurrence.timestamp && event.service === occurrence.service)
      || events.find(event => !["edge_request", "request_completed", "external_request"].includes(event.event) &&
        ((issue?.errorCode && event.errorCode === issue.errorCode) || (!issue?.errorCode && issue?.errorType && event.errorType === issue.errorType)));
    if (match) return match;
    return state.occurrenceIndex === 0 && issue?.sample ? issue.sample : occurrence;
  };
  state.exceptionRecord = () => {
    const record = state.occurrenceRecord();
    if (record?.errorStack || record?.errorType) return { record, fromSample: false };
    const sample = state.selectedIssue?.sample;
    return sample?.errorStack || sample?.errorType ? { record: sample, fromSample: true } : { record: null, fromSample: false };
  };
  // A timeline step's "Show fields" opens the single All fields view on that record.
  state.fieldsRecord = null;
  state.showStepFields = event => { state.fieldsRecord = event; state.selectRequestTab("fields", true); };
  state.fieldsView = () => state.fieldsRecord || state.occurrenceRecord();
  state.toggleStep = key => { state.expandedSteps = { ...state.expandedSteps, [key]: !state.expandedSteps[key] }; };
  state.requestTabs = [["timeline", "Timeline"], ["request", "Request"], ["exception", "Exception"], ["fields", "All fields"]];
  state.selectRequestTab = (tab, focus = false, manual = false) => {
    if (manual && tab === "fields") state.fieldsRecord = null;
    state.requestTab = tab;
    if (focus) nextTick(() => document.getElementById("errs-tab-" + tab)?.focus());
  };
  state.requestTabKey = (event, tab) => {
    const keys = state.requestTabs.map(([key]) => key);
    const index = keys.indexOf(tab);
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: keys.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    state.selectRequestTab(keys[(next + keys.length) % keys.length], true);
  };
  state.requestTitle = () => {
    const o = state.currentOccurrence();
    if (!o) return "";
    if (o.requestPath) return `${o.method || ""} ${o.requestPath}`.trim();
    const route = state.occurrenceRoute(o);
    if (route) return route;
    if (state.selectedIssue?.route) return `${state.selectedIssue.method || ""} ${state.selectedIssue.route}`.trim();
    return o.jobId ? `Job ${state.selectedIssue?.queue || ""}`.trim() : `${state.selectedIssue?.code || "Record"} · route not recorded`;
  };
  // The failing record rarely carries a duration; the request's own records do.
  state.requestMs = () => {
    const o = state.currentOccurrence();
    if (Number.isFinite(Number(o?.ms)) && o.ms !== undefined) return Number(o.ms);
    const envelope = (state.trace?.events || []).find(event => event.event === "request_completed" && Number.isFinite(Number(event.ms)));
    return envelope ? Number(envelope.ms) : null;
  };
  state.curlFor = occurrence => occurrence?.requestPath && ["GET", "HEAD"].includes(occurrence.method || "GET")
    ? `curl -i ${occurrence.method === "HEAD" ? "-I " : ""}'${window.location.origin}${occurrence.requestPath}'` : "";
  state.copyValue = async (value, label) => {
    try { await navigator.clipboard.writeText(String(value)); state.copyStatus = `${label} copied.`; }
    catch { state.copyStatus = "Copy is not available in this browser. Select the text instead."; }
  };
  state.recordJson = record => JSON.stringify(record || {}, null, 2);

  // ---- Settings and diagnostics (lazy) -----------------------------------
  state.closeSettings = () => { const menu = document.querySelector(".errs-ds"); if (menu?.open) { menu.open = false; menu.querySelector("summary")?.focus(); } };
  state.toggleSettings = event => {
    state.settingsOpen = !!event?.target?.open;
    if (!state.settingsOpen) return;
    if (state.statsState === "idle") loadStats();
    if (state.telemetryState === "idle") loadTelemetry();
  };
  async function loadStats() {
    const current = ++statsVersion;
    state.statsState = "loading";
    try {
      const response = await http.get("/api/admin/errors/stats");
      if (disposed || current !== statsVersion) return;
      state.stats = response.data;
      state.statsState = response.data?.available === false ? "unavailable" : "ready";
    } catch { if (!disposed && current === statsVersion) state.statsState = "unavailable"; }
  }
  async function loadTelemetry() {
    state.telemetryState = "loading";
    try {
      const response = await http.get("/api/admin/errors/investigation", { params: { window: "1h" } });
      if (disposed) return;
      state.telemetry = response.data;
      state.telemetryState = "ready";
    } catch { if (!disposed) state.telemetryState = "unavailable"; }
  }
  state.telemetryText = value => ({
    ready: "Central logs answer.", empty: "Central logs answer; nothing to report in the last hour.", partial: "Central logs answer with partial coverage.",
    stale: "Central logs answer, but expected application telemetry is stale or missing.", disabled: "Central logs are not configured.",
    misconfigured: "Central log configuration is invalid.", unreachable: "Central logs did not answer.", busy: "Central logs are busy. Retry shortly.",
  })[value] || "Central log status is unknown.";
  state.statBarHeight = (bucket, key) => {
    const max = Math.max(1, ...(state.stats?.buckets || []).map(b => (b.error || 0) + (b.warn || 0) + (b.info || 0)));
    return Math.round(((bucket[key] || 0) / max) * 40);
  };
  state.clearHistory = async () => {
    if (!window.confirm("Clear the Redis error history? Central logs are not affected.")) return;
    try { await http.delete("/api/admin/errors"); state.copyStatus = "Redis history cleared."; state.statsState = "idle"; loadStats(); load(); }
    catch { state.copyStatus = "Could not clear the Redis history."; }
  };
  state.exportHistory = async () => {
    try {
      const response = await http.get("/api/admin/errors", { params: { offset: 0, limit: 5000 } });
      const cols = ["ts", "level", "module", "message", "service", "status", "route", "repoId", "userId", "viewer", "requestId"];
      const lines = [cols.join(",")];
      for (const entry of response.data?.entries || []) {
        const row = { ...(entry.raw?.[0] || {}), ...entry };
        lines.push(cols.map(col => { const v = row[col] == null ? "" : String(row[col]); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }).join(","));
      }
      const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url; a.download = `errors-${new Date().toISOString().slice(0, 19)}.csv`;
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      state.copyStatus = "Redis history exported.";
    } catch { state.copyStatus = "Could not export the Redis history."; }
  };

  // The Data source menu closes on an outside click, like a popover.
  const outside = event => { const menu = document.querySelector(".errs-ds"); if (menu?.open && !menu.contains(event.target)) menu.open = false; };
  document.addEventListener("click", outside);
  state.on("dispose", () => document.removeEventListener("click", outside));

  load().then(() => { if (state.errView !== "list") focusHeading(); });
  const poll = interval(() => { if (state.errView === "list" && !state.issueLoading && document.visibilityState !== "hidden") load({ quiet: true }); }, 60000);
  state.on("dispose", () => { disposed = true; window.clearTimeout(searchTimer); version++; traceVersion++; statsVersion++; interval.cancel(poll); });
};
