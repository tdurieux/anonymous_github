require("ts-node/register/transpile-only");
const { expect } = require("chai");
const http = require("http");
const { setTimeout } = require("timers");

describe("graceful shutdown", function () {
  this.timeout(5000);

  it("lets an in-flight request finish, then closes the server", async () => {
    const { closeServer } = require("../src/core/shutdown");
    const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 100));
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    const response = new Promise((resolve, reject) => {
      http.get({ port, path: "/" }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve(body));
      }).on("error", reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    await closeServer(server, 2000);
    expect(await response).to.equal("done");
    expect(Date.now() - started).to.be.lessThan(1000);
    expect(server.listening).to.equal(false);
  });

  it("drops connections that outlive the grace period", async () => {
    const { closeServer } = require("../src/core/shutdown");
    const server = http.createServer((req, res) => res.write("streaming"));
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    const closed = new Promise((resolve) => {
      http.get({ port, path: "/" }, (res) => { res.on("data", () => {}); res.on("close", resolve); }).on("error", resolve);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    await closeServer(server, 150);
    await closed;
    expect(Date.now() - started).to.be.within(100, 1000);
  });

  function probe(gate, path) {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    let passed = false;
    gate({ path }, res, () => { passed = true; });
    return { res, passed };
  }

  it("answers health checks itself and passes other requests on", () => {
    const { healthGate, isDraining } = require("../src/core/shutdown");
    expect(isDraining()).to.equal(false);
    const gate = healthGate(["/healthcheck"]);
    const health = probe(gate, "/healthcheck");
    expect(health.passed).to.equal(false);
    expect(health.res.code).to.equal(200);
    const page = probe(gate, "/");
    expect(page.passed).to.equal(true);
    expect(page.res.headers.connection).to.equal(undefined);
  });

  it("runs every step in order, survives a failing step and exits 0", async () => {
    const shutdownModule = require("../src/core/shutdown");
    const order = [];
    shutdownModule.onShutdown("first", async () => { order.push("first"); });
    shutdownModule.onShutdown("broken", () => { throw new Error("boom"); });
    shutdownModule.onShutdown("last", () => { order.push("last"); });
    const exit = process.exit;
    let code;
    process.exit = (value) => { code = value; };
    try {
      await shutdownModule.shutdown("SIGTERM", { timeoutMs: 1000 });
    } finally {
      process.exit = exit;
    }
    expect(order).to.deep.equal(["first", "last"]);
    expect(code).to.equal(0);
  });

  it("fails health checks and closes connections once draining", () => {
    const { healthGate, isDraining } = require("../src/core/shutdown");
    expect(isDraining()).to.equal(true); // set by the shutdown test above
    const gate = healthGate(["/healthcheck"]);
    const health = probe(gate, "/healthcheck");
    expect(health.res.code).to.equal(503);
    const page = probe(gate, "/");
    expect(page.passed).to.equal(true);
    expect(page.res.headers.connection).to.equal("close");
  });
});
