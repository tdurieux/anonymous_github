const { expect } = require("chai");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const process = require("node:process");

const gulpfile = path.resolve(__dirname, "../gulpfile.js");
const source = fs.readFileSync(gulpfile, "utf8");
const groups = Object.fromEntries(
  [...source.matchAll(/const (\w+Files) = \[([\s\S]*?)\];/g)].map(match => [
    match[1], [...match[2].matchAll(/"([^"]+)"/g)].map(file => file[1]),
  ])
);

describe("asset build", function () {
  this.timeout(15000);
  let directory;

  beforeEach(function () {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "anonymous-assets-"));
    fs.mkdirSync(path.join(directory, "public/script"), { recursive: true });
    fs.writeFileSync(path.join(directory, "public/script/main.js"), 'globalThis.appLoaded = "cascade";');
    for (const file of Object.values(groups).flat()) {
      const target = path.join(directory, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.endsWith(".css")
        ? `.cascade { color: ${file.endsWith("/landing.css") ? "red" : "blue"}; }`
        : `globalThis.assetOrder.push(${JSON.stringify(file)});`);
    }
  });

  afterEach(function () {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function build() {
    return spawnSync(process.execPath, [
      "-e",
      `require(${JSON.stringify(gulpfile)}).default(error => {
        if (error) { console.error(error); process.exitCode = 1; }
      });`,
    ], { cwd: directory, encoding: "utf8", timeout: 10000 });
  }

  it("preserves script dependencies and CSS precedence and hashes completed assets", function () {
    const result = build();
    expect(result.status, result.stderr).to.equal(0);
    for (const [bundle, group] of [["core", "coreJsFiles"], ["markdown", "markdownFiles"], ["pdf", "pdfFiles"], ["editor", "editorFiles"], ["notebook", "notebookFiles"], ["org", "orgFiles"], ["highlight", "highlightFiles"], ["mermaid", "mermaidFiles"]]) {
      const context = { assetOrder: [] };
      vm.runInNewContext(fs.readFileSync(path.join(directory, `public/script/${bundle}.min.js`), "utf8"), context);
      expect(context.assetOrder).to.deep.equal(groups[group]);

    }
    expect(fs.readFileSync(path.join(directory, "public/css/all.min.css"), "utf8")).to.equal(".cascade{color:#00f}".repeat(groups.cssFiles.length - 1) + ".cascade{color:red}");
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "public/asset-manifest.json"), "utf8"));
    expect(Object.keys(manifest)).to.have.length(11);
    const appContext = {};
    vm.runInNewContext(fs.readFileSync(path.join(directory, "public/script/vendor.min.js"), "utf8"), appContext);
    expect(appContext.appLoaded).to.equal("cascade");
    for (const [name, hashed] of Object.entries(manifest)) {
      const content = fs.readFileSync(path.join(directory, "public", name.endsWith(".css") ? "css" : "script", name));
      const hash = require("node:crypto").createHash("md5").update(content).digest("hex").slice(0, 10);
      expect(hashed).to.equal(name.replace(".", `.${hash}.`));
    }
  });

  it("drops library rules nobody uses and gives the first page only the rules it needs", function () {
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true }); fs.writeFileSync(path.join(directory, file), text); };
    write("public/css/bootstrap.min.css", ".btn,.unused{color:red}.card{color:green}.st-ready{color:blue}@media print{.unused{color:red}}");
    write("public/css/style.css", ".btn:not(.unused){top:0}.card .btn{top:1px}:is(.card,.btn) b{top:2px}:is(.card,.nope) b{top:3px}p:not(:is(.card)){top:4px}@font-face{font-family:Lost;src:url(a)}@keyframes spin{to{top:0}}.card{animation:spin 1s}");
    write("public/script/main.js", 'globalThis.names = ["btn", "st-" + status];');
    write("public/partials/later.htm", '<div class="card"></div>');
    const result = build();
    expect(result.status, result.stderr).to.equal(0);
    const css = name => fs.readFileSync(path.join(directory, `public/css/${name}.min.css`), "utf8");
    expect(css("all")).to.include(".card{color:green}").and.to.include(".st-ready{").and.to.include(".btn:not(.unused)").and.to.include("@keyframes spin");
    expect(css("all")).not.to.match(/[,}]\.unused|@media print/);
    expect(css("base")).to.include(".st-ready{").and.to.include(".btn:not(.unused){").and.to.include("p:not(:is(.card))").and.to.include(":is(.card,.btn) b");
    expect(css("base")).not.to.match(/\.card\{|\.card \.btn|\.nope|@font-face|@keyframes/);
  });

  it("ships the upstream PDF.js bytes without a second minification pass", function () {
    const upstream = fs.readFileSync(path.join(path.dirname(gulpfile), groups.pdfFiles[0]));
    fs.writeFileSync(path.join(directory, groups.pdfFiles[0]), upstream);
    const result = build();
    expect(result.status, result.stderr).to.equal(0);
    const bundled = fs.readFileSync(path.join(directory, "public/script/pdf.min.js"));
    expect(bundled.equals(upstream)).to.equal(true);
  });

  it("rejects invalid PDF.js without publishing a manifest", function () {
    fs.writeFileSync(path.join(directory, groups.pdfFiles[0]), "function {");
    const result = build();
    expect(result.status).not.to.equal(0);
    expect(result.stderr).to.include("SyntaxError");
    expect(fs.existsSync(path.join(directory, "public/asset-manifest.json"))).to.equal(false);
  });

  it("fails on missing input without publishing a manifest", function () {
    fs.unlinkSync(path.join(directory, groups.coreJsFiles[0]));
    const result = build();
    expect(result.status).not.to.equal(0);
    expect(result.stderr).to.include("File not found");
    expect(fs.existsSync(path.join(directory, "public/asset-manifest.json"))).to.equal(false);
  });

  it("fails on invalid JavaScript without publishing a manifest", function () {
    fs.writeFileSync(path.join(directory, groups.markdownFiles[0]), "function {");
    const result = build();
    expect(result.status).not.to.equal(0);
    expect(result.stderr).to.match(/uglify|ERROR/);
    expect(fs.existsSync(path.join(directory, "public/asset-manifest.json"))).to.equal(false);
  });
});
