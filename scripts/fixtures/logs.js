// Synthetic Admin › Logs answers, shared by scripts/dev-mock.js and
// scripts/preview-errors.js. Generated records only: no production data.
// A tiny LogsQL subset (field filters, negation, numeric comparisons, in(),
// words) runs over the synthetic error records plus generated request traffic.
require("ts-node/register/transpile-only");
const { logsRequest, FACET_FIELDS, balanced } = require("../../src/server/admin-logs");

const MIN = 60 * 1000;
const pick = (list, i) => list[i % list.length];

/** Synthetic records in VictoriaLogs shape (string values, _time and _msg), newest first. */
function logsFixture(errorFixture, now = Date.now()) {
  const rows = [];
  const add = (row) => rows.push(Object.fromEntries(Object.entries({ _time: row.timestamp, _msg: row.event, ...row }).filter(([key, value]) => key !== "timestamp" && value !== undefined && value !== null).map(([key, value]) => [key, String(value)])));
  // Traces repeat their failing record and external calls: add each record once.
  for (const row of new Set([...errorFixture.records, ...errorFixture.external, ...Object.values(errorFixture.traces).flat(), ...(errorFixture.deployments || [])])) add(row);
  // Ordinary traffic: edge requests and API envelopes, with a quiet night and a busy afternoon.
  const routes = [["GET", "/api/repo/:repoId/file/:path"], ["GET", "/r/:repoId/:path"], ["GET", "/api/repo/:repoId/files"], ["GET", "/api/user"], ["GET", "/api/repo/:repoId/zip"], ["POST", "/api/repo/:repoId/refresh"]];
  const countries = ["DE", "US", "FR", "CN", "GB", "IN", "BR"];
  const browsers = ["Chrome", "Firefox", "Safari", "Edge", "bot"];
  for (let i = 0; i < 2600; i++) {
    const minutesAgo = (i * 0.553) % 1440;
    const [method, route] = pick(routes, i * 7 + Math.floor(i / 13));
    const status = i % 97 === 0 ? 404 : i % 61 === 0 ? 304 : i % 211 === 0 ? 429 : 200;
    const t = new Date(now - minutesAgo * MIN - (i % 1000)).toISOString();
    add({ timestamp: t, service: "nginx", severity: "info", event: "edge_request", method, route, status, ms: 20 + (i * 37) % 900,
      country: pick(countries, i * 3), uaFamily: pick(browsers, i * 5), viaCloudflare: i % 4 ? "true" : "false" });
    if (i % 3 === 0) add({ timestamp: t, service: pick(["api", "streamer"], i), severity: i % 50 === 0 ? "warn" : "info", event: i % 50 === 0 ? "request_slow" : "request_completed",
      method, route, status, ms: 15 + (i * 53) % 4000, release: "4b2c1e9a7d" });
  }
  add({ timestamp: new Date(now - 182 * MIN).toISOString(), service: "api", severity: "info", event: "deployment", deploymentId: "dep-synthetic-1", deploymentPhase: "completed", release: "4b2c1e9a7d" });
  return rows.sort((a, b) => b._time.localeCompare(a._time));
}

/** Splits a query into tokens, keeping quoted strings together. */
function tokens(q) {
  return (String(q).match(/(?:[^\s"']+|"(?:\\.|[^"])*"|'[^']*')+/g) || []).filter((t) => t !== "*" && t.toUpperCase() !== "AND");
}
const unquote = (value) => /^".*"$/.test(value) ? value.slice(1, -1).replace(/\\(.)/g, "$1") : /^'.*'$/.test(value) ? value.slice(1, -1) : value;
function matcher(q) {
  const checks = tokens(q).map((token) => {
    const negate = /^[-!]/.test(token);
    const body = negate ? token.slice(1) : token;
    const field = body.match(/^([\w.]+):(.*)$/);
    let test;
    if (!field) { const word = unquote(body).toLowerCase(); test = (row) => JSON.stringify(row).toLowerCase().includes(word); }
    else {
      const [, name, raw] = field;
      const cmp = raw.match(/^(>=|<=|>|<)(-?\d+(?:\.\d+)?)$/);
      const list = raw.match(/^in\((.*)\)$/);
      if (cmp) test = (row) => { const v = Number(row[name]); const n = Number(cmp[2]); return Number.isFinite(v) && ({ ">=": v >= n, "<=": v <= n, ">": v > n, "<": v < n })[cmp[1]]; };
      else if (list) { const values = list[1].split(",").map((v) => unquote(v.trim())); test = (row) => values.includes(row[name]); }
      else if (raw === "*") test = (row) => row[name] !== undefined && row[name] !== "";
      else { const value = unquote(raw.replace(/^=/, "")); test = (row) => row[name] === value; }
    }
    return (row) => negate ? !test(row) : test(row);
  });
  return (row) => checks.every((check) => check(row));
}

/** The /api/admin/logs/<kind> answer, or null when the request is invalid (400). */
function logsAnswer(kind, query, rows, { scenario = "" } = {}) {
  let request;
  try { request = logsRequest(query, kind); } catch { return null; }
  if (scenario === "nologs" || scenario === "offline") return { state: "unavailable", reason: scenario === "nologs" ? "disabled" : "unreachable", rows: [], series: [], facets: [] };
  if (!balanced(request.q)) return { state: "invalid_query", error: "Unbalanced parentheses: every ( needs a matching ).", rows: [], series: [], facets: [] };
  if (/[()|]|\bOR\b/.test(request.q.replace(/in\([^)]*\)/g, "")) && !/^\s*$/.test(request.q)) {
    return { state: "invalid_query", error: `cannot parse \`query\` arg [${request.q.slice(0, 120)}]: the synthetic preview supports field filters, negation, comparisons and in() only`, rows: [], series: [], facets: [] };
  }
  const from = Date.parse(request.start), to = Date.parse(request.end);
  const match = matcher(request.q);
  const found = rows.filter((row) => { const t = Date.parse(row._time); return t >= from && t < to && match(row); });
  if (kind === "query") return { state: "ready", rows: found.slice(0, request.limit), truncated: false, limit: request.limit };
  if (kind === "hits") {
    const step = request.step * 1000;
    const series = new Map();
    for (const row of found) {
      const bucket = new Date(Math.floor(Date.parse(row._time) / step) * step).toISOString().replace(".000Z", "Z");
      const severity = row.severity || "none";
      const points = series.get(severity) || new Map();
      points.set(bucket, (points.get(bucket) || 0) + 1);
      series.set(severity, points);
    }
    return { state: "ready", start: request.start, end: request.end, step: request.stepLabel, stepSeconds: request.step,
      series: [...series.entries()].map(([severity, points]) => ({ severity, total: [...points.values()].reduce((a, b) => a + b, 0), points: [...points.entries()].sort() })) };
  }
  const facets = request.fields.map((field) => {
    const counts = new Map();
    for (const row of found) if (row[field] !== undefined) counts.set(row[field], (counts.get(row[field]) || 0) + 1);
    return { field, values: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([value, hits]) => ({ value, hits })) };
  }).filter((facet) => facet.values.length);
  return { state: "ready", facets };
}

module.exports = { logsFixture, logsAnswer, FACET_FIELDS };
