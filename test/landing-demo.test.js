const { expect } = require("chai");
const { setTimeout, clearTimeout } = require("node:timers");
const path = require("node:path");
const vm = require("node:vm");
const { buildSync } = require("esbuild");

const code = buildSync({ entryPoints: [path.join(__dirname, "../public/script/landing-demo.js")], bundle: true, write: false, format: "cjs", platform: "browser" }).outputFiles[0].text;
const ROOT = ["src", "README.md", "LICENSE"].map(name => ({ name, type: name === "src" ? "dir" : "file", size: 100 }));

function setup(answers = {}, { still = true } = {}) {
  const requests = [], stored = {};
  const reply = url => {
    if (answers[url] !== undefined) return answers[url];
    if (url.endsWith("/contents/")) return ROOT;
    if (url.includes("/commits")) return [{ commit: { author: { name: "Ada Lovelace" } }, author: { login: "ada" } }];
    if (url.includes("/users/")) return { name: "Ada Lovelace", company: "" };
    if (url.endsWith("README.md")) return "# Engine\n\nWritten by Ada Lovelace at the University of London. Version C++ (beta).";
    return "";
  };
  const window = {
    AbortController,
    matchMedia: () => ({ matches: still }),
    sessionStorage: { setItem: (key, value) => { stored[key] = JSON.parse(value); } },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const value = reply(url);
      if (value instanceof Error) throw value;
      const ok = typeof value !== "number";
      return { ok, status: ok ? 200 : value, json: async () => value, text: async () => value };
    },
  };
  const timeout = (callback, ms) => setTimeout(callback, ms).unref();
  timeout.cancel = clearTimeout;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports });
  const state = { on() {} };
  module.exports.installLandingDemo(state, window, { timeout });
  const load = input => { state.demo.input = input; return state.demoLoad(); };
  const inked = () => JSON.parse(JSON.stringify(state.demo.view.blocks)).flatMap(block => block.parts).filter(part => part.n).map(part => part.text);
  return { state, load, inked, requests, stored };
}

describe("landing page demo", () => {
  it("starts with a complete example and makes no request", () => {
    const { state, inked, requests } = setup();
    expect(inked()).to.include.members(["Jane Smith", "MIT CSAIL"]);
    expect(state.demoCount()).to.equal(5);
    expect(requests).to.have.length(0);
  });

  it("reads a public repository from GitHub only, without a referrer or credentials", async () => {
    const { state, load, inked, requests } = setup();
    await load("https://github.com/ada/engine/tree/main");
    expect(state.demo.status).to.equal("ready");
    expect(inked()).to.include.members(["Ada Lovelace", "University of London"]);
    for (const { url, options } of requests) {
      expect(url).to.match(/^https:\/\/(?:api\.github\.com|raw\.githubusercontent\.com)\//);
      expect(options).to.include({ referrerPolicy: "no-referrer", credentials: "omit" });
    }
  });

  it("switches a term off and adds one", async () => {
    const { state, load, inked } = setup();
    await load("ada/engine");
    state.demoToggle(state.demo.terms.find(term => term.text === "Ada Lovelace"));
    expect(inked()).to.not.include("Ada Lovelace");
    state.demo.add = " beta ";
    state.demoAdd();
    expect(inked()).to.include("beta");
    expect(state.demo.add).to.equal("");
  });

  it("explains invalid input, missing repositories, rate limits and lost connections", async () => {
    const api = "https://api.github.com/repos/ada/engine/contents/";
    const invalid = setup();
    await invalid.load("nonsense");
    expect(invalid.state.demoStatus()).to.match(/owner\/name/);
    expect(invalid.requests).to.have.length(0);
    for (const [answer, message] of [[404, /private or doesn/], [403, /GitHub limits/], [new TypeError("offline"), /could not be reached/]]) {
      const { state, load } = setup({ [api]: answer });
      await load("ada/engine");
      expect(state.demo.status).to.equal("error");
      expect(state.demoStatus()).to.match(message);
    }
  });

  it("hands the repository and the selected terms to the form, escaped", async () => {
    const { state, load, stored } = setup();
    await load("ada/engine");
    state.demoToggle(state.demo.terms.find(term => term.text === "Ada Lovelace"));
    state.demo.add = "C++ (beta)";
    state.demoAdd();
    state.demoContinue();
    const saved = stored["github-access-draft"];
    expect(saved.path).to.equal("/anonymize");
    expect(saved.draft.sourceUrl).to.equal("https://github.com/ada/engine");
    expect(saved.addTerms).to.include("University of London");
    expect(saved.addTerms).to.not.include("Ada Lovelace");
    expect(saved.addTerms.some(term => term.includes("C\\+\\+"))).to.equal(true);
  });

  it("keeps the comparison visible while its slider has focus", () => {
    // The slider lies over the whole stage, and focused inputs get an opaque fill.
    const css = require("fs").readFileSync("public/css/base.min.css", "utf8");
    const { window } = new (require("jsdom").JSDOM)(`<style>${css}</style><div class="lp-stage"><input class="lp-range" type="range"></div><input id="other">`);
    const fill = element => { element.focus(); return window.getComputedStyle(element).backgroundColor; };
    expect(fill(window.document.querySelector(".lp-range"))).to.not.equal(fill(window.document.querySelector("#other")));
    expect(fill(window.document.querySelector(".lp-range"))).to.match(/^(?:transparent|none|rgba\(0, 0, 0, 0\)|)$/);
  });
});
