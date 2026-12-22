const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { URLSearchParams } = require("node:url");

const read = name => fs.readFileSync(path.join(__dirname, "../public/script", name), "utf8");
const load = (source, names) => {
  const sandbox = { URLSearchParams, encodeURIComponent };
  vm.runInNewContext(source.replace(/^export /gm, "").replace(/^import .*$/gm, "") + `;this.out = { ${names} };`, sandbox);
  return sandbox.out;
};

describe("admin links", () => {
  const { adminTo } = load(read("admin-links.js"), "adminTo");
  it("escapes identifiers and quotes in every link", () => {
    expect(adminTo.repo("a/b")).to.equal("/admin/repositories/a%2Fb");
    expect(adminTo.userId("abc")).to.equal("/admin/users/id:abc");
    expect(adminTo.errors({ repoId: "r-1" })).to.equal("/admin/errors?q=repo%3Ar-1");
    const logs = new URLSearchParams(adminTo.logs({ repoId: 'x" OR *' }).split("?")[1]);
    expect(logs.get("q")).to.equal('repoId:="x\\" OR *"');
    expect(logs.get("range")).to.equal("24h");
  });
});

describe("admin chart axes", () => {
  const source = read("admin-chart.js");
  const { chartTicks, tickIndexes } = load(source.slice(0, source.indexOf("export const AdminChart")), "chartTicks, tickIndexes");
  it("labels evenly spaced rows and always the newest one", () => {
    for (const count of [1, 2, 7, 15, 24, 30, 60, 365]) {
      const ticks = [...tickIndexes(count, 5)];
      expect(ticks.at(-1)).to.equal(count - 1);
      expect(ticks.length).to.be.at.most(5);
      expect(new Set(ticks.slice(1).map((t, i) => t - ticks[i])).size).to.be.at.most(1);
    }
    expect([...tickIndexes(0)]).to.deep.equal([]);
  });
  it("starts at zero and covers the largest value", () => {
    for (const max of [1, 3, 14, 96, 3816]) {
      const ticks = [...chartTicks(max)];
      expect(ticks[0]).to.equal(0);
      expect(ticks.at(-1)).to.be.at.least(max);
    }
  });
});
