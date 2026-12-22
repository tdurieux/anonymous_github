const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../public/script/identity.js"), "utf8").replace(/^export /gm, "");
const sandbox = {};
vm.runInNewContext(source + ";this.out = { parseRepository, redactParts, findIdentities, readmeBlocks, readmeExcerpt, fileExcerpt, topIdentities };", sandbox);
const { parseRepository, redactParts, findIdentities, readmeBlocks, readmeExcerpt, fileExcerpt, topIdentities } = sandbox.out;
const values = items => [...items].map(item => item.text);
const slots = parts => [...parts].filter(part => part.n).map(part => part.text);

describe("identity detection", () => {
  it("accepts repository names and URLs, and refuses anything else", () => {
    for (const input of ["tdurieux/anonymous_github", "https://github.com/tdurieux/anonymous_github", "github.com/tdurieux/anonymous_github/tree/main?x=1", " www.github.com/tdurieux/anonymous_github.git "])
      expect({ ...parseRepository(input) }).to.deep.equal({ owner: "tdurieux", repo: "anonymous_github" });
    for (const input of ["", "tdurieux", "https://gitlab.com/a/b", "a b/c", "../..", "owner/.."]) expect(parseRepository(input), input).to.equal(null);
  });

  it("finds names, institutions, emails and usernames that the files state", () => {
    const readme = "# Tool\nDeveloped by [Jane Smith](https://jane.dev) at the University of Oslo.\nWrite to jane@uio.no. Clone git@github.com:jsmith/tool.git or see https://github.com/jsmith/tool\n"
      + "```bibtex\n@article{x, author = {Smith, Jane and Müller, Zoé}, title={T}}\n```";
    const items = findIdentities({ owner: "jsmith", texts: [readme], people: [{ name: "Jane Smith", login: "jsmith" }, { name: "Not Mentioned", login: "ghost" }, { name: "dependabot[bot]", login: "dependabot[bot]" }] });
    expect(values(items)).to.include.members(["Jane Smith", "Müller, Zoé", "University of Oslo", "jane@uio.no", "jsmith"]);
    expect(values(items)).to.not.include("Not Mentioned");
    expect(values(items).join()).to.not.match(/ghost|dependabot|git@/);
  });

  it("reads CITATION.cff, package.json, pyproject and licenses", () => {
    expect(values(findIdentities({ texts: ["authors:\n  - family-names: Kumar\n    given-names: Ravi"] }))).to.include.members(["Kumar", "Ravi"]);
    expect(values(findIdentities({ texts: ['{ "author": "Ada Byron <ada@lab.org>" }'] }))).to.include.members(["Ada Byron", "ada@lab.org"]);
    expect(values(findIdentities({ texts: ['authors = [{ name = "Ada Byron", email = "ada@lab.org" }]'] }))).to.include("Ada Byron");
    expect(values(findIdentities({ texts: ["MIT License\n\nCopyright (c) 2019-2024 Ada Byron\n\nPermission is hereby granted"] }))).to.deep.equal(["Ada Byron"]);
    expect(values(findIdentities({ texts: ["Copyright (c) 2024 The Authors. Copyright (C) <year>  <name of author>"] }))).to.deep.equal([]);
  });

  it("suggests a surname used on its own, and one entry per institution", () => {
    expect(values(findIdentities({ texts: ["Developed by Jane Smith.\nSee Smith et al., 2026."] }))).to.deep.equal(["Jane Smith", "Smith"]);
    expect(values(findIdentities({ texts: ["Developed by Jane Smith."] }))).to.deep.equal(["Jane Smith"]);
    expect(values(findIdentities({ texts: ["A project of KTH Royal Institute of Technology."] }))).to.deep.equal(["KTH Royal Institute of Technology"]);
  });

  it("redacts whole words, prefers the longest term and hides whole URLs", () => {
    const terms = [{ text: "Smith", n: 1 }, { text: "Jane Smith", n: 2 }, { text: "ann", n: 3 }];
    const text = "Jane Smith, SMITH and Blacksmith plan https://x.org/smith/repo.";
    expect(slots(redactParts(text, terms))).to.deep.equal(["Jane Smith", "SMITH", "https://x.org/smith/repo"]);
    expect([...redactParts(text, terms)].map(part => part.text).join("")).to.equal(text);
    expect(slots(redactParts("C++ (a.b)", [{ text: "C++", n: 1 }]))).to.deep.equal(["C++"]);
  });

  it("turns Markdown into plain blocks without markup, images or HTML", () => {
    const blocks = readmeBlocks("<!-- x -->\n# A *title*\n[![b](i)](l)\n\nHello [you](u), `code` and <b>bold</b>\nsame line\n\n- item\n\n| a | b |\n\n```sh\nrun\n```");
    expect([...blocks].map(block => [block.type, block.text])).to.deep.equal([["h", "A title"], ["p", "Hello you, code and bold same line"], ["p", "item"], ["pre", "run"]]);
  });

  it("keeps the passages that name people when it shortens a README", () => {
    const filler = Array.from({ length: 30 }, (_, i) => `## Part ${i}\n\n${"word ".repeat(40)}\n`).join("\n");
    const excerpt = readmeExcerpt(`# Tool\n\nIntro text.\n\n${filler}\n## Contact\n\nAsk Jane Smith.`, [{ text: "Jane Smith", n: 1 }]);
    expect(excerpt.title).to.equal("Tool");
    expect(values(excerpt.blocks)).to.include.members(["Intro text.", "Contact", "Ask Jane Smith."]);
    expect(excerpt.blocks.length).to.be.at.most(9);
    expect(fileExcerpt(Array.from({ length: 50 }, (_, i) => i === 40 ? "by Jane Smith" : "line " + i).join("\n"), [{ text: "Jane Smith", n: 1 }], 10)).to.include("Jane Smith");
  });

  it("stays fast on long hostile input", () => {
    const started = Date.now();
    for (const piece of ["Aa ", "a@", "[", "\n", "author={", "(c) ", "a.", "**_", "< "]) {
      findIdentities({ owner: "x-y", texts: [piece.repeat(60000)] });
      readmeBlocks(piece.repeat(60000));
    }
    expect(Date.now() - started).to.be.below(5000);
  });

  it("keeps frequent short names and institutions when the list is long", () => {
    const names = Array.from({ length: 9 }, (_, i) => ({ text: "Person Name" + i, kind: "Name", count: 1 }));
    const kept = values(topIdentities([...names, { text: "Smith", kind: "Name", count: 20 }, { text: "MIT", kind: "Affiliation", count: 1 }], 5));
    expect(kept).to.have.length(5);
    expect(kept).to.include.members(["Smith", "MIT"]);
  });

  it("finds authors listed with their institution", () => {
    const find = text => values(findIdentities({ texts: [text] }));
    expect(find("Code and data by Jane Smith (MIT CSAIL).")).to.include.members(["Jane Smith", "MIT CSAIL"]);
    expect(find("A study by Ada Lovelace, Ravi Kumar and J. Doe at the University of London. The code runs.")).to.include.members(["Ada Lovelace", "Ravi Kumar", "J. Doe", "University of London"]);
    expect(find("Sorted by File Size and grouped by Test Suite.")).to.deep.equal([]);
  });
  it("stays fast on hostile text", () => {
    const start = Date.now();
    for (const text of ["by " + "Ab ".repeat(20000), "by Ab Cd, ".repeat(6000), "Ab and ".repeat(9000), "A.".repeat(30000), "by " + "A".repeat(60000)]) findIdentities({ texts: [text] });
    expect(Date.now() - start).to.be.below(1500);
  });
});
