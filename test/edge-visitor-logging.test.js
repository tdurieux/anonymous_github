const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
require("ts-node/register/transpile-only");
const { LOG_EVENTS } = require("../src/core/log-schema");

const root = path.join(__dirname, "..");
const vrl = fs.readFileSync(path.join(root, "deploy/logging/sanitize.vrl"), "utf8");
const KEY = "k".repeat(40);

function collectorEvents() {
  const line = vrl.split("\n").find((l) => l.includes("record.event) { out.event = record.event }"));
  return new Set(JSON.parse(line.slice(line.indexOf("["), line.indexOf("]") + 1)));
}

/** Runs the deployed sanitizer on nginx edge records with the pinned Vector image. */
function sanitizeEdge(context, records, key) {
  const image = fs.readFileSync(path.join(root, "deploy/logging/compose.yml"), "utf8").match(/image: (timberio\/vector:[^\s]+)/)[1].split("@")[0];
  const probe = spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) context.skip();
  const input = records.map((r) => JSON.stringify({ file: "/host/nginx/anonymous.access.json", message: JSON.stringify(r) })).join("\n") + "\n";
  const env = key === undefined ? [] : ["-e", `LOG_VISITOR_KEY=${key}`];
  const run = spawnSync("docker", ["run", "--rm", "-i", "--network", "none", "--memory", "256m", ...env, image, "vrl", "-i", "/dev/stdin", vrl + "\nencode_json(.)"], { input, encoding: "utf8", timeout: 60000 });
  expect(run.status, run.stderr).to.equal(0);
  return run.stdout.trim().split("\n").map((line) => JSON.parse(JSON.parse(line)));
}

describe("edge visitor logging", function () {
  this.timeout(90000);

  it("keeps every schema event in the collector allowlist", () => {
    const allowed = collectorEvents();
    const missing = [...new Set(Object.values(LOG_EVENTS))].filter((event) => !allowed.has(event));
    expect(missing, "add these events to sanitize.vrl").to.deep.equal([]);
  });

  it("stores day-scoped visitor, network and agent hashes, never the raw values", function () {
    const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
    const base = { time: "2026-12-10T10:00:00+00:00", status: 200, route: "/", method: "GET", cloudflare_peer: "1", country: "FR", user_agent: ua };
    const out = sanitizeEdge(this, [
      { ...base, client_ip: "198.51.100.7" },
      { ...base, client_ip: "198.51.100.7", time: "2026-12-10T23:59:00+00:00" },
      { ...base, client_ip: "198.51.100.8" },
      { ...base, client_ip: "198.51.100.7", time: "2026-12-11T00:01:00+00:00" },
      { ...base, client_ip: "2001:db8:1:2::5", user_agent: "python-requests/2.32", country: "<script>" },
      { ...base, client_ip: "not-an-ip", user_agent: "", cloudflare_peer: "0" },
    ], KEY);
    const stored = JSON.stringify(out);
    for (const raw of ["198.51.100", "2001:db8", "Mozilla", "python-requests", "<script>"]) expect(stored).not.to.include(raw);
    expect(out[0].visitor).to.match(/^[a-f0-9]{16}$/);
    expect(out[1].visitor, "same IP, same day").to.equal(out[0].visitor);
    expect(out[2].visitor, "other IP").not.to.equal(out[0].visitor);
    expect(out[2].network, "same /24").to.equal(out[0].network);
    expect(out[3].visitor, "next day").not.to.equal(out[0].visitor);
    expect(out[0].userAgent).to.equal(out[1].userAgent).and.match(/^[a-f0-9]{16}$/);
    expect(out[0]).to.include({ ipVersion: 4, country: "FR", uaFamily: "chrome", viaCloudflare: true });
    expect(out[4]).to.include({ ipVersion: 6, uaFamily: "tool" }).and.not.to.have.property("country");
    expect(out[5]).to.include({ uaFamily: "none", viaCloudflare: false }).and.not.to.have.any.keys("visitor", "network", "userAgent");
  });

  it("writes no visitor hashes without a strong key", function () {
    const record = { time: "2026-12-10T10:00:00+00:00", status: 429, route: "/", client_ip: "198.51.100.7", user_agent: "curl/8.0", cloudflare_peer: "1" };
    for (const key of [undefined, "short"]) {
      const [out] = sanitizeEdge(this, [record], key);
      expect(out).to.include({ uaFamily: "tool", event: "edge_request" }).and.not.to.have.any.keys("visitor", "network", "userAgent");
    }
  });
});
