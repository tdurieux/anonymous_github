const { expect } = require("chai");
require("ts-node/register/transpile-only");
const { Readable } = require("node:stream");
const mongoose = require("mongoose");
const db = require("../src/server/database");
const Repository = require("../src/core/Repository").default;
const AnonymizedFile = require("../src/core/AnonymizedFile").default;
const Repo = require("../src/core/model/anonymizedRepositories/anonymizedRepositories.model").default;
const File = require("../src/core/model/files/files.model").default;
const uri = process.env.PERFORMANCE_MONGO_URI;

describe("GitHub tree listing", () => {
  it("records symbolic links (mode 120000)", () => {
    const GitHubStream = require("../src/core/source/GitHubStream").default;
    const source = Object.create(GitHubStream.prototype);
    source.data = { repoId: "links" };
    const [link, file] = source.tree2Tree([
      { path: "docs/nb.ipynb", mode: "120000", type: "blob", sha: "a", size: 30 },
      { path: "nb.ipynb", mode: "100644", type: "blob", sha: "b", size: 900 },
    ]);
    expect(link).to.include({ name: "nb.ipynb", path: "docs", symlink: true });
    expect(file).to.not.have.property("symlink");
  });
});

(uri ? describe : describe.skip)("git symbolic links", function () {
  this.timeout(30000);
  let repo;
  const links = {};
  before(async () => {
    if (!/\/perf_test_[A-Za-z0-9_-]+(?:\?|$)/.test(uri)) throw Error("An isolated perf_test_ database is required");
    await mongoose.connect(uri); db.isConnected = true;
  });
  after(async () => { db.isConnected = false; await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  beforeEach(async () => {
    await Promise.all([Repo, File].map(model => model.deleteMany({})));
    repo = new Repository(await Repo.create({ repoId: "links", owner: new mongoose.Types.ObjectId(), status: "ready",
      statusDate: new Date(), anonymizeDate: new Date(), treeGeneration: "g1",
      source: { type: "GitHubStream", repositoryName: "fixture/repo" }, options: { terms: ["secret"] } }));
    Object.defineProperty(repo, "source", { value: {
      getFileContent: async file => Readable.from([Buffer.from(links[file.filePath] ?? "real content")]),
    } });
    const row = (path, name, extra = {}) => ({ repoId: "links", treeGeneration: "g1", path, name, sha: name, size: 10, ...extra });
    await File.insertMany([
      row("notebooks/experiments", "nb.ipynb"),
      row("notebooks/secret", "data.csv"),
      row("docs/notebooks", "nb.ipynb", { symlink: true }),
      row("docs", "hop.ipynb", { symlink: true }),
      row("docs", "escape.txt", { symlink: true }),
      row("docs", "loop.txt", { symlink: true }),
      row("docs", "folder", { symlink: true }),
      row("", "notebooks", { size: undefined }),
    ]);
    Object.assign(links, {
      "docs/notebooks/nb.ipynb": "../../notebooks/experiments/nb.ipynb",
      "docs/hop.ipynb": "notebooks/nb.ipynb",
      "docs/escape.txt": "../../../etc/passwd",
      "docs/loop.txt": "loop.txt",
      "docs/folder": "../notebooks",
    });
  });
  const open = path => new AnonymizedFile({ repository: repo, anonymizedPath: path }).followSymlink();

  it("serves the file a link points to", async () => {
    const file = await open("docs/notebooks/nb.ipynb");
    expect(await file.originalPath()).to.equal("notebooks/experiments/nb.ipynb");
    expect(file.anonymizedPath).to.equal("notebooks/experiments/nb.ipynb");
    expect(await (await open("docs/hop.ipynb")).originalPath()).to.equal("notebooks/experiments/nb.ipynb");
  });

  it("leaves regular files alone", async () => {
    const file = new AnonymizedFile({ repository: repo, anonymizedPath: "notebooks/experiments/nb.ipynb" });
    expect(await file.followSymlink()).to.equal(file);
  });

  it("refuses links outside the repository, loops and folders", async () => {
    const code = path => open(path).then(() => null, error => error.message);
    expect(await code("docs/escape.txt")).to.equal("symlink_outside_repository");
    expect(await code("docs/loop.txt")).to.equal("symlink_loop");
    expect(await code("docs/folder")).to.equal("file_not_found");
  });

  it("never lets a link reach outside the repository's own files", async () => {
    await File.insertMany([
      { repoId: "other", treeGeneration: "g1", path: "", name: "private.txt", sha: "p", size: 1 },
      { repoId: "links", treeGeneration: "old", path: "", name: "retired.txt", sha: "r", size: 1 },
      { repoId: "links", treeGeneration: "g1", path: "", name: ".gitmodules", sha: "m", size: 1 },
      { repoId: "links", treeGeneration: "g1", path: "", name: "vendor", sha: "s", size: 0, submodule: "unsupported" },
    ]);
    const traversals = {
      "../../../etc/passwd": "symlink_outside_repository",
      "/etc/passwd": "symlink_outside_repository",
      "//etc/passwd": "symlink_outside_repository",
      "..\\..\\etc\\passwd": "symlink_outside_repository",
      "C:/Windows/win.ini": "symlink_outside_repository",
      "../notebooks/../../../etc/passwd": "symlink_outside_repository",
      "..": "symlink_outside_repository",
      ".": "file_not_found", // the docs folder itself
      "../../": "symlink_outside_repository",
      "": "symlink_outside_repository",
      "nb.ipynb\0../../etc/passwd": "symlink_outside_repository",
      "%2e%2e/%2e%2e/etc/passwd": "file_not_found",
      "../../other/private.txt": "symlink_outside_repository",
      "../retired.txt": "file_not_found",
      "../.gitmodules": "file_not_found",
      "../vendor": "file_not_found",
    };
    for (const [target, expected] of Object.entries(traversals)) {
      links["docs/escape.txt"] = target;
      const outcome = await open("docs/escape.txt").then(file => `served ${file.filePath}`, error => error.message);
      expect(outcome, JSON.stringify(target)).to.equal(expected);
    }
  });

  it("gives the target its anonymized path", async () => {
    links["docs/hop.ipynb"] = "../notebooks/secret/data.csv";
    const file = await open("docs/hop.ipynb");
    expect(file.anonymizedPath).to.not.include("secret");
    expect(await file.originalPath()).to.equal("notebooks/secret/data.csv");
  });
});
