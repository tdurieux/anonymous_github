const { expect } = require("chai");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("owner alert migration deployment", function () {
  this.timeout(10000);
  function deploy(options = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "owner-alert-deploy-"));
    const statePath = path.join(directory, "state.json"), logPath = path.join(directory, "calls.jsonl");
    fs.mkdirSync(path.join(directory, "scripts"));
    fs.copyFileSync(path.join(__dirname, "../scripts/deploy.sh"), path.join(directory, "scripts/deploy.sh"));
    fs.writeFileSync(statePath, JSON.stringify({ ...options }));
    fs.writeFileSync(path.join(directory, ".env"), "SESSION_SECRET=x\nSHARED_CACHE_ENABLED=true\nSHARED_CACHE_BYTES=\"95\"\n");
    fs.writeFileSync(path.join(directory, "git"), `#!/usr/bin/env node
const fs = require("fs"), state = JSON.parse(fs.readFileSync(process.env.TASK_DOCKER_STATE));
fs.appendFileSync(process.env.TASK_DOCKER_LOG, JSON.stringify(["git", ...process.argv.slice(2)]) + "\\n");
process.exit(state.cacheCodeChanged ? 1 : 0);
`, { mode: 0o755 });
    fs.writeFileSync(path.join(directory, "docker"), `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2), state = JSON.parse(fs.readFileSync(process.env.TASK_DOCKER_STATE));
fs.appendFileSync(process.env.TASK_DOCKER_LOG, JSON.stringify(args) + "\\n");
const finish = (output = "", code = 0) => { fs.writeFileSync(process.env.TASK_DOCKER_STATE, JSON.stringify(state)); process.stdout.write(output); process.exit(code); };
if (args[0] === "image" && args[1] === "inspect") {
  if (args.some(a => a.includes("Labels"))) finish(state.badProtocol ? "<no value>" : "recipient-v2");
  finish(state.built ? "sha:new" : "sha:old");
}
if (args[0] === "inspect") {
  if (args.some(a => a.includes("Config.Env"))) finish(state.sharedCache ? "SHARED_CACHE_ENABLED=true\\nSHARED_CACHE_BYTES=" + (state.oldBytes || "95") + "\\nAPP_RELEASE=" + (state.oldRelease ?? "1234567") + "\\n" : "");
  if (args.some(a => a.includes("Labels"))) finish(state.oldProtocol || "<no value>");
  if (args.includes("{{.State.Running}}")) finish(state.stopped && !state.refuseStop ? "false" : "true");
  finish(state.unhealthy ? "unhealthy" : "healthy");
}
if (args[0] === "stop" || args[0] === "rm") finish();
if (args[0] === "compose") {
  if (args[1] === "build") { if (state.signal) { process.kill(process.ppid, state.signal); finish(); } if (state.buildFails) finish("", 1); state.built = true; finish(); }
  if (args[1] === "stop") { state.stopped = true; finish(); }
  if (args[1] === "run" && args.at(-1).endsWith("check-github-app-key.js")) { finish("", args.includes(state.preflightFails) ? 1 : 0); }
  if (args[1] === "run") { if (state.reconcileFails) finish("", 1); state.reconciled = true; finish(); }
  if (args[1] === "up") { if (args.includes("streamer")) state.streamers = true; else state.api = true; finish(); }
  if (args[1] === "ps") {
    if (args.includes("-q")) finish(args.includes("streamer") ? "old-api\\nold-1\\nold-2\\nold-3\\nold-4\\n" : "new-api");
    if (args.includes("streamer")) finish(state.streamers ? "new-1\\nnew-2\\nnew-3\\nnew-4\\n" : "old-1\\nold-2\\nold-3\\nold-4\\n");
    finish();
  }
}
finish("unexpected docker call", 2);
`, { mode: 0o755 });
    try {
      const result = spawnSync("bash", [path.join(directory, "scripts/deploy.sh")], {
        encoding: "utf8", timeout: 8000,
        env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH,
          APP_RELEASE: "abcdef1", DEPLOY_OPERATION: options.operation || "deploy", HEALTH_TIMEOUT: options.unhealthy ? "1" : "90", MIGRATION_HEALTH_TIMEOUT: options.unhealthy ? "1" : "900", COORDINATED_RESTART: String(options.coordinated ?? 0), FORCE: String(options.force ?? 1), STREAMER_REPLICAS: "4", TASK_DOCKER_STATE: statePath, TASK_DOCKER_LOG: logPath },
      });
      return { ...result, calls: fs.readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }

  it("records finite deployment start, restart and rollback outcome", () => {
    const result = deploy({operation:"rollback"});
    expect(result.status, result.stderr).equal(0);
    const events = result.stdout.split("\n").filter(line=>line.startsWith("{")).map(JSON.parse);
    expect(events.map(row=>row.deploymentPhase)).deep.equal(["start","restart","finish"]);
    expect(events.at(-1)).include({deploymentOperation:"rollback",deploymentOutcome:"completed",release:"abcdef1",exitCode:0});
    expect(new Set(events.map(row=>row.deploymentId)).size).equal(1);
    expect(events.at(-1).restartMs).at.least(0);
  });
  for (const [signal, code] of [["SIGHUP",129],["SIGINT",130],["SIGTERM",143]]) it(`records ${signal} termination as failed`, () => {
    const result=deploy({signal,operation:"rollback"});
    expect(result.status,result.stderr).equal(code);
    const events=result.stdout.split("\n").filter(line=>line.startsWith("{")).map(JSON.parse);
    expect(events.at(-1)).include({deploymentPhase:"finish",deploymentOutcome:"failed",exitCode:code});
  });
  it("records failure when API or streamers fail health checks", () => {
    const result=deploy({unhealthy:true});
    expect(result.status).not.equal(0);
    const events=result.stdout.split("\n").filter(line=>line.startsWith("{")).map(JSON.parse);
    expect(events.at(-1)).include({deploymentPhase:"finish",deploymentOutcome:"failed"});
    expect(events.at(-1).exitCode).not.equal(0);
  });
  for (const preflightFails of ["anonymous_github", "streamer"]) it(`keeps working containers when ${preflightFails} key preflight fails`, () => {
    const result = deploy({ preflightFails });
    expect(result.status).not.to.equal(0);
    expect(result.calls.some(args => args[0] === "compose" && ["stop", "up"].includes(args[1]))).to.equal(false);
    expect(result.calls.some(args => args.includes("./build/scripts/reconcile-legacy-owner-alerts.js"))).to.equal(false);
  });
  it("checks both replacement services before stopping working instances", () => {
    const result = deploy();
    expect(result.status, result.stderr).to.equal(0);
    const stop = result.calls.findIndex(args => args[1] === "stop");
    for (const service of ["anonymous_github", "streamer"]) {
      const check = result.calls.findIndex(args => args.includes(service) && args.includes("./build/scripts/check-github-app-key.js"));
      expect(check).to.be.greaterThan(-1); expect(check).to.be.lessThan(stop);
      expect(result.calls[check]).to.include.members(["--no-deps", "--rm", "--entrypoint", "node"]);
    }
  });
  const composeCall = (result, verb) => result.calls.findIndex(args => args[0] === "compose" && args[1] === verb);
  function expectCoordinated(result) {
    expect(result.status, result.stderr).to.equal(0);
    const stop = composeCall(result, "stop"), up = composeCall(result, "up");
    expect(stop).to.be.greaterThan(-1); expect(up).to.be.greaterThan(stop);
    expect(result.calls[up]).to.include.members(["--force-recreate", "streamer=4"]);
    expect(result.calls.some(args => args.includes("streamer=8"))).to.equal(false);
  }
  it("swaps streamers without stopping the site when shared cache settings and code are unchanged", () => {
    const result = deploy({ oldProtocol: "recipient-v2", sharedCache: true });
    expect(result.status, result.stderr).to.equal(0);
    expect(composeCall(result, "stop")).to.equal(-1);
    expect(result.calls.some(args => args.includes("streamer=8"))).to.equal(true);
    expect(result.calls.find(args => args[0] === "git")).to.include.members(["1234567", "abcdef1", "src/core/blob-cache.ts"]);
    const stopOld = result.calls.findIndex(args => args[0] === "stop"), rm = result.calls.findIndex(args => args[0] === "rm");
    expect(result.calls[stopOld]).to.include.members(["-t", "old-1", "old-4"]);
    expect(rm).to.be.greaterThan(stopOld); expect(result.calls[rm]).to.include.members(["old-1", "old-4"]);
  });
  it("restarts the standby API and waits for it before restarting the primary", () => {
    const result = deploy({ oldProtocol: "recipient-v2", sharedCache: true });
    expect(result.status, result.stderr).to.equal(0);
    const upOf = (service) => result.calls.findIndex(args => args[0] === "compose" && args[1] === "up" && args.at(-1) === service);
    const standby = upOf("anonymous_github_standby"), primary = upOf("anonymous_github");
    expect(standby).to.be.greaterThan(-1); expect(primary).to.be.greaterThan(standby);
    expect(result.calls[primary]).to.include.members(["--force-recreate", "--timeout", "20"]);
    expect(result.calls.slice(standby + 1, primary).some(args => args[0] === "inspect" && args.at(-1) === "new-api")).to.equal(true);
  });
  it("coordinates when shared cache settings change", () => {
    expectCoordinated(deploy({ oldProtocol: "recipient-v2", sharedCache: true, oldBytes: "90" }));
  });
  it("coordinates when the cache index code changed since the running release", () => {
    expectCoordinated(deploy({ oldProtocol: "recipient-v2", sharedCache: true, cacheCodeChanged: true }));
  });
  it("coordinates when the running release is unknown", () => {
    expectCoordinated(deploy({ oldProtocol: "recipient-v2", sharedCache: true, oldRelease: "" }));
  });
  it("coordinates when requested explicitly", () => {
    expectCoordinated(deploy({ oldProtocol: "recipient-v2", sharedCache: false, coordinated: 1 }));
  });
  it("does not start new cache writers when an old writer fails to stop", () => {
    const result = deploy({ oldProtocol: "recipient-v2", coordinated: 1, refuseStop: true });
    expect(result.status).not.to.equal(0);
    expect(result.calls.some(args => args[0] === "compose" && args[1] === "up")).to.equal(false);
  });
  it("stops and verifies every legacy writer before starting any migration-capable instance", () => {
    const result = deploy();
    expect(result.status, result.stderr).to.equal(0);
    const stop = result.calls.findIndex(args => args[0] === "compose" && args[1] === "stop");
    const up = result.calls.findIndex(args => args[0] === "compose" && args[1] === "up");
    expect(stop).to.be.greaterThan(-1); expect(up).to.be.greaterThan(stop);
    const reconcile = result.calls.findIndex(args => args.includes("./build/scripts/reconcile-legacy-owner-alerts.js"));
    expect(reconcile).to.be.greaterThan(stop); expect(reconcile).to.be.lessThan(up);
    expect(result.calls[reconcile]).to.include("./build/scripts/reconcile-legacy-owner-alerts.js");
    const checked = result.calls.slice(stop + 1, up).filter(args => args[0] === "inspect").map(args => args.at(-1));
    expect(checked).to.deep.equal(["old-api", "old-1", "old-2", "old-3", "old-4"]);
    expect(result.calls[stop]).to.include.members(["anonymous_github", "streamer"]);
    expect(result.calls[up]).to.include.members(["--force-recreate", "streamer=4"]);
    const api = result.calls.findIndex(args => args[0] === "compose" && args[1] === "up" && args.at(-1) === "anonymous_github");
    expect(api).to.be.greaterThan(up);
    for (const name of ["new-1", "new-2", "new-3", "new-4"]) {
      expect(result.calls.slice(up + 1, api).some(args => args[0] === "inspect" && args.at(-1) === name)).to.equal(true);
    }
  });
  it("stops recipient-v1 writers before restoring permanent recipient suppression", () => {
    const result = deploy({ oldProtocol: "recipient-v1" });
    expect(result.status, result.stderr).to.equal(0);
    const stop = result.calls.findIndex(args => args[0] === "compose" && args[1] === "stop");
    const reconcile = result.calls.findIndex(args => args.includes("./build/scripts/reconcile-legacy-owner-alerts.js"));
    const up = result.calls.findIndex(args => args[0] === "compose" && args[1] === "up");
    expect(stop).to.be.greaterThan(-1); expect(reconcile).to.be.greaterThan(stop); expect(up).to.be.greaterThan(reconcile);
  });
  it("aborts before migration starts if a legacy writer remains running", () => {
    const result = deploy({ refuseStop: true });
    expect(result.status).not.to.equal(0);
    expect(result.stderr).to.include("still running");
    expect(result.calls.some(args => args[0] === "compose" && args[1] === "up")).to.equal(false);
  });
  it("keeps old containers running if the image build fails", () => {
    const result = deploy({ buildFails: true });
    expect(result.status).not.to.equal(0);
    expect(result.calls.some(args => args[0] === "compose" && ["stop", "up"].includes(args[1]))).to.equal(false);
  });
  it("keeps old containers running if the replacement lacks migration support", () => {
    const result = deploy({ badProtocol: true });
    expect(result.status).not.to.equal(0);
    expect(result.stderr).to.include("lacks recipient alert migration support");
    expect(result.calls.some(args => args[0] === "compose" && ["stop", "up"].includes(args[1]))).to.equal(false);
  });
  it("starts no application instance if rollback reconciliation cannot be prepared", () => {
    const result = deploy({ reconcileFails: true });
    expect(result.status).not.to.equal(0);
    expect(result.calls.some(args => args[0] === "compose" && args[1] === "up")).to.equal(false);
  });
  for (const stopped of [true, false]) it(`reconciles legacy ${stopped ? "stopped" : "running"} containers when the replacement was already built`, () => {
    const result = deploy({ built: true, stopped, force: 0 });
    expect(result.status, result.stderr).to.equal(0);
    const reconcile = result.calls.findIndex(args => args.includes("./build/scripts/reconcile-legacy-owner-alerts.js"));
    const up = result.calls.findIndex(args => args[0] === "compose" && args[1] === "up");
    expect(reconcile).to.be.greaterThan(-1); expect(up).to.be.greaterThan(reconcile);
    expect(result.stdout).not.to.include("nothing to deploy");
  });
});
