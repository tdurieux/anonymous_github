const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { setImmediate } = require("node:timers");
const { fetch } = globalThis;
const express = require("express");
process.env.LOG_REDIS_MIRROR = "off";
require("ts-node/register/transpile-only");
const { logContext, setLogContext, logIdentity, jobTrace } = require("../src/core/log-context");
const { logRecord } = require("../src/core/log-record");
const { monitorRequests, RequestMetrics } = require("../src/core/request-monitoring");
const { loggedJob } = require("../src/queue/log-job");
const { logRequestUser, logProjectViewer, handleError } = require("../src/server/routes/route-utils");
const { safeRedisLog } = require("../src/server/admin-log-investigation");

const OWNER = "0123456789abcdef01234567";
const VISITOR = "89abcdef0123456789abcdef";
const ADMIN = "fedcba9876543210fedcba98";
const sessionReq = (id, extra = {}) => ({ user: { user: { _id: id, id, isAdmin: false, username: "u" + id.slice(0, 4), ...extra } } });

describe("log identity context", function () {
  this.timeout(20000);

  it("sets validated repoId, userId and viewer on the context and drops invalid IDs", () => {
    const store = {};
    logContext.run(store, () => {
      setLogContext({ repoId: "my-repo_1", userId: OWNER, viewer: "owner" });
      setLogContext({ pullRequestId: "../etc", gistId: "a/b", userId: "Owner@example.com", viewer: "reviewer" });
      setLogContext({ userId: "0123456789ABCDEF01234567" });
    });
    expect(store).to.deep.equal({ repoId: "my-repo_1", userId: OWNER, viewer: "owner" });
    const tooShort = {};
    logContext.run(tooShort, () => setLogContext({ repoId: "ab", gistId: "x".repeat(201) }));
    expect(tooShort).to.deep.equal({});
  });

  it("withholds userId from a visitor on an anonymized route and keeps it for the owner", () => {
    const route = "/api/repo/:repoId/file/:path";
    expect(logIdentity({ route, service: "api", repoId: "r123", userId: VISITOR, viewer: "visitor" }))
      .to.deep.equal({ repoId: "r123", viewer: "visitor" });
    // No viewer label yet (the project never resolved): still no userId.
    expect(logIdentity({ route, service: "api", userId: VISITOR })).to.deep.equal({});
    expect(logIdentity({ route: "other", service: "api", userId: VISITOR })).to.deep.equal({});
    expect(logIdentity({ service: "streamer", userId: VISITOR })).to.deep.equal({});
    for (const viewer of ["owner", "coauthor", "admin"]) {
      expect(logIdentity({ route, service: "api", repoId: "r123", userId: OWNER, viewer }, {}, "warn"))
        .to.deep.equal({ repoId: "r123", userId: OWNER, viewer });
    }
    // Account routes record the signed-in user; jobs record the owner.
    expect(logIdentity({ route: "/api/user/:action", service: "api", userId: OWNER }, {}, "error")).to.deep.equal({ userId: OWNER });
    expect(logIdentity({ route: "/api/billing/checkout", service: "api", userId: OWNER }, {}, "warn")).to.deep.equal({ userId: OWNER });
    // Routine request records never carry userId: the /api/user call on every
    // page load would otherwise be matched by time to the repoId a reviewer opens.
    for (const level of ["info", "debug", undefined]) {
      expect(logIdentity({ route: "/api/user", service: "api", userId: OWNER }, {}, level)).to.deep.equal({});
      expect(logIdentity({ route: "/api/repo/:repoId/files", service: "api", repoId: "r123", userId: OWNER, viewer: "owner" }, {}, level))
        .to.deep.equal({ repoId: "r123", viewer: "owner" });
    }
    expect(logIdentity({ service: "worker", userId: OWNER, repoId: "r123" })).to.deep.equal({ repoId: "r123", userId: OWNER });
    // Logger arguments cannot inject identities; only a repoId in a job or on an anonymized route.
    const injected = { userId: OWNER, gistId: "upstream-gist", viewer: "owner", repoId: "r999" };
    expect(logIdentity({ route: "/api/user", service: "api" }, injected)).to.deep.equal({});
    expect(logIdentity({ route: "/api/repo/:owner/:repo/readme", service: "api" }, { repoId: "private-owner" })).to.deep.equal({});
    expect(logIdentity({ route: "/w/:repoId/:path", service: "api" }, injected)).to.deep.equal({ repoId: "r999" });
    expect(logIdentity({ service: "worker" }, injected)).to.deep.equal({ repoId: "r999" });
  });

  it("labels viewers from the session and the project owner", () => {
    const viewer = (req, owner, coauthor) => {
      const store = { route: "/api/repo/:repoId/files", service: "api" };
      logContext.run(store, () => {
        logRequestUser(req, {}, () => undefined);
        if (owner !== undefined) logProjectViewer(req, owner, coauthor);
      });
      return logIdentity(store, {}, "warn");
    };
    expect(viewer({}, undefined)).to.deep.equal({ viewer: "anonymous" });
    expect(viewer(sessionReq(VISITOR), undefined)).to.deep.equal({ viewer: "visitor" });
    expect(viewer(sessionReq(VISITOR), OWNER)).to.deep.equal({ viewer: "visitor" });
    expect(viewer(sessionReq(OWNER), OWNER)).to.deep.equal({ viewer: "owner", userId: OWNER });
    expect(viewer(sessionReq(VISITOR), OWNER, () => true)).to.deep.equal({ viewer: "coauthor", userId: VISITOR });
    expect(viewer(sessionReq(ADMIN, { isAdmin: true }), OWNER)).to.deep.equal({ viewer: "admin", userId: ADMIN });
    // Account routes get the user without a viewer label.
    const account = { route: "/dashboard", service: "api" };
    logContext.run(account, () => logRequestUser(sessionReq(OWNER), {}, () => undefined));
    expect(logIdentity(account, {}, "warn")).to.deep.equal({ userId: OWNER });
  });

  it("puts identity set by a handler after next() on the request-completed record", async () => {
    const records = [];
    const log = { info: (...args) => records.push(logRecord("info", "requests", args)), warn: (...args) => records.push(logRecord("warn", "requests", args)) };
    const app = express();
    app.use(monitorRequests("api", new RequestMetrics(), log));
    app.use((req, _res, next) => { req.user = req.get("x-test-user") ? sessionReq(req.get("x-test-user")).user : undefined; next(); });
    app.use(logRequestUser);
    app.get("/api/repo/:repoId/files", async (req, res) => {
      await new Promise((resolve) => setImmediate(resolve));
      setLogContext({ repoId: req.params.repoId });
      logProjectViewer(req, OWNER);
      res.json([]);
    });
    app.get("/api/user/quota", (_req, res) => res.json({}));
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const [url, user] of [["/api/repo/abc123/files", OWNER], ["/api/repo/abc123/files", VISITOR], ["/api/repo/abc123/files"], ["/api/user/quota", OWNER]]) {
        const res = await fetch(base + url, { headers: user ? { "x-test-user": user } : {} });
        expect(res.status).to.equal(200);
        await res.text();
      }
      await new Promise((resolve) => setImmediate(resolve));
    } finally { server.close(); }
    const pick = (r) => ({ event: r.event, repoId: r.repoId, userId: r.userId, viewer: r.viewer });
    expect(records.map(pick)).to.deep.equal([
      // Info records carry no userId, even for the owner (see logIdentity).
      { event: "request_completed", repoId: "abc123", userId: undefined, viewer: "owner" },
      { event: "request_completed", repoId: "abc123", userId: undefined, viewer: "visitor" },
      { event: "request_completed", repoId: "abc123", userId: undefined, viewer: "anonymous" },
      { event: "request_completed", repoId: undefined, userId: undefined, viewer: undefined },
    ]);
    expect(JSON.stringify(records[1])).not.to.include(VISITOR);
  });

  it("records repoId and the owner's userId on job records", async () => {
    const records = [];
    const trace = logContext.run({ requestId: "123e4567-e89b-42d3-a456-426614174000" }, () => jobTrace(OWNER));
    expect(trace.ownerId).to.equal(OWNER);
    expect(jobTrace("not-an-id")).not.to.have.property("ownerId");
    await loggedJob("download", async () => {
      records.push(logRecord("error", "queue", ["job failed", {}]));
    })({ data: { repoId: "job-repo", ...trace }, attemptsMade: 0 });
    expect(records[0]).to.include({ repoId: "job-repo", userId: OWNER, service: "worker" });
    await loggedJob("download", async () => {
      records.push(logRecord("error", "queue", ["job failed", {}]));
    })({ data: { repoId: "bad/repo", ownerId: "x" }, attemptsMade: 0 });
    expect(records[1]).not.to.have.any.keys("repoId", "userId");
  });

  it("gives 5xx route errors route, method, errorType and errorStack", () => {
    const lines = [];
    const write = process.stdout.write;
    process.stdout.write = function (chunk, ...rest) {
      if (typeof chunk === "string" && chunk.startsWith("{")) { lines.push(chunk); const cb = rest.find((v) => typeof v === "function"); if (cb) cb(); return true; }
      return write.call(this, chunk, ...rest);
    };
    try {
      logContext.run({ route: "/api/repo/:repoId/files", method: "GET", service: "api", repoId: "abc123", viewer: "visitor", userId: VISITOR }, () => {
        let error;
        try { require("../src/core/log-reproduction").requestReproduction(undefined, "GET"); } catch (e) { error = e; }
        const res = { headersSent: false, status() { return this; }, json() { return this; } };
        handleError(error, res, { originalUrl: "/api/repo/abc123/files" });
      });
    } finally { process.stdout.write = write; }
    const record = JSON.parse(lines.find((line) => line.includes('"severity":"error"')));
    expect(record).to.include({ route: "/api/repo/:repoId/files", method: "GET", errorType: "TypeError", httpStatus: 500, repoId: "abc123", viewer: "visitor" });
    expect(record.errorStack).to.match(/^at requestReproduction \(src\/core\/log-reproduction\.ts:/);
    expect(record).not.to.have.property("userId");
  });

  it("keeps identity fields through the Redis mirror projection", () => {
    const row = safeRedisLog({ ts: new Date().toISOString(), level: "error", module: "route", message: "x",
      raw: [{ service: "api", event: "application_log", route: "/api/repo/:repoId/files", repoId: "abc123", viewer: "owner", userId: OWNER, gistId: "g-123", pullRequestId: "p-123" }] });
    expect(row.raw[0]).to.include({ repoId: "abc123", viewer: "owner", userId: OWNER, gistId: "g-123", pullRequestId: "p-123" });
    const visitor = safeRedisLog({ ts: new Date().toISOString(), level: "error", module: "route", message: "x",
      raw: [{ service: "api", event: "application_log", route: "/api/repo/:repoId/files", viewer: "visitor", userId: VISITOR }] });
    expect(visitor.raw[0]).to.include({ viewer: "visitor" }).and.not.to.have.property("userId");
  });

  describe("collector allowlist", () => {
    const vrl = fs.readFileSync(path.join(__dirname, "..", "deploy/logging/sanitize.vrl"), "utf8");
    const { anonymizedRoute, accountRoute } = require("../src/core/log-context");
    const { LOG_ROUTES } = require("../src/core/log-diagnostic-schema");

    it("keeps the same identity fields and route classes as the logger", () => {
      expect(vrl).to.include('["repoId", "pullRequestId", "gistId"] }\n  for_each(id_keys)');
      expect(vrl).to.include('includes(["owner", "coauthor", "admin", "visitor", "anonymous"], record.viewer)');
      expect(vrl).to.include("r'^[a-f0-9]{24}$'");
      const anonymized = new RegExp(vrl.match(/anonymized_route = service == "streamer" \|\| match\(log_route, r'([^']+)'\)/)[1]);
      const accountLine = vrl.match(/account_route = includes\((\[[^\]]+\]), log_route\) \|\| match\(log_route, r'([^']+)'\) \|\| match\(log_route, r'([^']+)'\)/);
      const accountList = JSON.parse(accountLine[1]);
      const vrlAccount = (route) => accountList.includes(route) || new RegExp(accountLine[2]).test(route) || new RegExp(accountLine[3]).test(route);
      for (const route of LOG_ROUTES) {
        expect(anonymized.test(route), route).to.equal(anonymizedRoute(route, "api"));
        expect(vrlAccount(route), route).to.equal(accountRoute(route));
      }
    });

    it("applies the double-blind rule in the deployed collector program", function () {
      const image = fs.readFileSync(path.join(__dirname, "..", "deploy/logging/compose.yml"), "utf8").match(/image: (timberio\/vector:[^\s]+)/)[1];
      const probe = spawnSync("docker", ["image", "inspect", image.split("@")[0]], { stdio: "ignore" });
      if (probe.error || probe.status !== 0) this.skip();
      const base = { timestamp: new Date().toISOString(), severity: "warn", event: "request_completed", module: "requests", method: "GET" };
      const records = [
        { ...base, service: "api", route: "/api/repo/:repoId/files", repoId: "my-repo", viewer: "owner", userId: OWNER },
        { ...base, service: "api", route: "/api/repo/:repoId/files", repoId: "my-repo", viewer: "visitor", userId: VISITOR },
        { ...base, service: "api", route: "/api/repo/:repoId/files", repoId: "my-repo", userId: VISITOR },
        { ...base, service: "api", route: "/api/user/:action", userId: OWNER },
        { ...base, service: "worker", userId: OWNER, repoId: "bad/id", gistId: "g-123", viewer: "reviewer" },
        { ...base, service: "api", route: "other", userId: VISITOR },
        { ...base, service: "api", route: "/api/repo/:owner/:repo/readme", repoId: "private-owner", userId: OWNER },
        { ...base, severity: "info", service: "api", route: "/api/user", userId: OWNER },
        { ...base, severity: "info", service: "worker", userId: OWNER },
      ];
      const input = records.map((r) => JSON.stringify({ file: "/host/docker/x/log.json", message: JSON.stringify({ attrs: { tag: "api" }, log: JSON.stringify(r) }) })).join("\n") + "\n";
      const run = spawnSync("docker", ["run", "--rm", "-i", "--network", "none", "--memory", "256m", image.split("@")[0], "vrl", "-i", "/dev/stdin", vrl + "\nencode_json(.)"], { input, encoding: "utf8", timeout: 60000 });
      expect(run.status, run.stderr).to.equal(0);
      const out = run.stdout.trim().split("\n").map((line) => JSON.parse(JSON.parse(line)));
      const pick = (o) => ({ repoId: o.repoId, gistId: o.gistId, userId: o.userId, viewer: o.viewer });
      expect(out.map(pick)).to.deep.equal([
        { repoId: "my-repo", gistId: undefined, userId: OWNER, viewer: "owner" },
        { repoId: "my-repo", gistId: undefined, userId: undefined, viewer: "visitor" },
        { repoId: "my-repo", gistId: undefined, userId: undefined, viewer: undefined },
        { repoId: undefined, gistId: undefined, userId: OWNER, viewer: undefined },
        { repoId: undefined, gistId: "g-123", userId: OWNER, viewer: undefined },
        { repoId: undefined, gistId: undefined, userId: undefined, viewer: undefined },
        { repoId: undefined, gistId: undefined, userId: OWNER, viewer: undefined },
        { repoId: undefined, gistId: undefined, userId: undefined, viewer: undefined },
        { repoId: undefined, gistId: undefined, userId: OWNER, viewer: undefined },
      ]);
    });
  });
});
