// The landing page demo: name a public repository, see what gives its authors
// away, and watch it being inked. The visitor's browser reads the repository
// straight from GitHub; the name typed here never reaches our server.
import { parseRepository, redactParts, findIdentities, topIdentities, readmeExcerpt, fileExcerpt } from "./identity.js";
import { termHints, escapeTermLine } from "../../src/core/term-hints";

const SAMPLE = {
  owner: "jane-smith", repo: "DeepLearnUtils",
  tree: [["data", 1], ["experiments", 1], ["src", 1], ["CITATION.cff"], ["LICENSE"], ["README.md"], ["train.py"]].map(([name, dir]) => ({ name, dir: !!dir })),
  readmeName: "README.md",
  readme: "# DeepLearnUtils\n\nCode and data for the paper. Developed by Jane Smith and Ravi Kumar at MIT CSAIL.\n\n## Reproduce the results\n\n```\npip install -r requirements.txt\npython train.py --seed 42\n```\n\n## Contact\n\nQuestions? Write to jane.smith@mit.edu.",
  file: { name: "train.py", text: "# Author: Jane Smith\n# Lab:    MIT CSAIL\nimport torch\nfrom utils import load_config\n\ndef train(config):\n    model = build(config)\n    for epoch in range(100):\n        loss = step(model)\n        log(epoch, loss)\n\ntrain(load_config(\n    \"/home/jsmith/base.yml\"))" },
  terms: [["Jane Smith", "Name", 2], ["Ravi Kumar", "Name", 1], ["MIT CSAIL", "Affiliation", 2], ["jane.smith@mit.edu", "Email", 1], ["jsmith", "Username", 1]].map(([text, kind, count]) => ({ text, kind, count })),
};
const README = /^readme(?:\.(?:md|markdown|mdown|rst|txt))?$/i;
// Files that usually state who wrote the code, the most telling first.
const AUTHOR_FILES = [/^citation\.(?:cff|bib)$/i, /^authors?(?:\.(?:md|txt))?$/i, /^contributors(?:\.(?:md|txt))?$/i, /^package\.json$/, /^pyproject\.toml$/, /^setup\.(?:py|cfg)$/, /^cargo\.toml$/i, /^description$/i, /^licen[cs]e(?:\.(?:md|txt))?$/i];
const MAX_FILE = 300000;

export function installLandingDemo(state, window, timers) {
  state.demo = { input: "", status: "sample", error: "", owner: "", repo: "", terms: [], add: "", view: null };
  const { demo } = state; // the reactive copy
  let source = null, controller = null, run = 0;

  const number = () => demo.terms.forEach((term, index) => { term.n = index + 1; });
  const render = () => {
    const active = demo.terms.filter(term => term.on), parts = text => redactParts(text, active);
    demo.view = {
      ...source.layout,
      tree: source.tree.map(entry => ({ dir: entry.dir, on: entry.name === source.readmeName, parts: parts(entry.name) })),
      title: parts(source.layout.title),
      blocks: source.layout.blocks.map(block => ({ type: block.type, parts: parts(block.text) })),
      file: source.layout.file && { name: source.layout.file.name, lines: source.layout.file.text.split("\n").map(line => ({ note: /^\s*(?:#|\/\/|\/\*|\*|--)/.test(line), parts: parts(line) })) },
    };
  };
  const show = (next, status) => {
    source = next;
    Object.assign(demo, { owner: next.owner, repo: next.repo, terms: next.terms.map(term => ({ on: true, ...term })), status, error: "" });
    number();
    // The excerpt is chosen once, so switching a term never moves the text.
    const readme = readmeExcerpt(next.readme, demo.terms, { title: next.repo });
    source.layout = { title: readme.title || next.repo, blocks: readme.blocks, file: next.file && { name: next.file.name, text: fileExcerpt(next.file.text, demo.terms) } };
    render();
  };
  show(SAMPLE, "sample");

  const fail = (message) => Object.assign(demo, { status: "error", error: message });
  const get = async (url, signal, type = "json") => {
    const response = await window.fetch(url, { signal, referrerPolicy: "no-referrer", credentials: "omit", ...(type === "json" ? { headers: { Accept: "application/vnd.github+json" } } : {}) });
    if (!response.ok) throw Object.assign(new Error("GitHub answered " + response.status), { status: response.status });
    return response[type]();
  };

  state.demoLoad = async () => {
    const target = parseRepository(demo.input);
    if (!target) return fail(demo.input.trim() ? "Enter a repository as owner/name, or paste its GitHub URL." : "Enter a public repository first.");
    controller?.abort();
    controller = new window.AbortController();
    const current = ++run, { signal } = controller;
    const timeout = timers.timeout(() => { if (current === run) controller.abort(); }, 15000);
    Object.assign(demo, { status: "loading", error: "", input: `${target.owner}/${target.repo}` });
    const api = `https://api.github.com/repos/${target.owner}/${target.repo}`;
    try {
      const [root, commits, profile] = await Promise.all([
        get(api + "/contents/", signal),
        get(api + "/commits?per_page=60", signal).catch(() => []),
        get(`https://api.github.com/users/${target.owner}`, signal).catch(() => ({})),
      ]);
      const files = root.filter(entry => entry.type === "file" && entry.size <= MAX_FILE);
      const readme = files.filter(entry => README.test(entry.name)).sort((a, b) => /\.m/i.test(b.name) - /\.m/i.test(a.name))[0];
      const telling = AUTHOR_FILES.map(pattern => files.find(entry => pattern.test(entry.name))).filter(Boolean).slice(0, 5);
      const read = async entry => {
        const text = await get(`https://raw.githubusercontent.com/${target.owner}/${target.repo}/HEAD/${encodeURIComponent(entry.name)}`, signal, "text").catch(() => "");
        // Licenses name their holder at the top; the rest is boilerplate.
        return { name: entry.name, text: /^licen/i.test(entry.name) ? text.slice(0, 700) : text };
      };
      const [readmeText, ...others] = await Promise.all([readme ? read(readme) : { text: "" }, ...telling.map(read)]);
      if (current !== run) return;
      const people = new Map();
      for (const { commit, author } of commits) if (commit?.author?.name) people.set(commit.author.name, { name: commit.author.name, login: author?.login });
      const found = topIdentities(findIdentities({ owner: target.owner, texts: [readmeText.text, ...others.map(file => file.text)], people: [...people.values()].slice(0, 30), profile }), 10);
      const hits = file => redactParts(file.text, found.map((term, i) => ({ text: term.text, n: i + 1 }))).filter(part => part.n).length;
      const file = others.filter(entry => entry.text.trim()).sort((a, b) => hits(b) - hits(a))[0];
      const order = [...root].sort((a, b) => (b.type === "dir") - (a.type === "dir") || a.name.localeCompare(b.name)).filter(entry => !entry.name.startsWith("."));
      const tree = order.slice(0, 10);
      if (readme && !tree.includes(readme)) tree.splice(-1, 1, readme);
      show({ ...target, terms: found, readme: readmeText.text, readmeName: readme?.name, file, tree: tree.map(entry => ({ name: entry.name, dir: entry.type === "dir" })) }, "ready");
      sweep();
    } catch (error) {
      if (current !== run) return;
      fail(error.status === 404 ? "This repository is private or doesn’t exist. Sign in to anonymize a private one."
        : [403, 429].includes(error.status) ? "GitHub limits how many repositories your network can open per hour. Try again later, or sign in."
        : error.name === "AbortError" ? "GitHub took too long to answer. Try again." : "GitHub could not be reached. Check your connection and try again.");
    } finally { timers.timeout.cancel(timeout); }
  };

  // Everything is legible first; then the divider crosses and inks it.
  const sweep = () => {
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    Object.assign(state, { split: still ? 38 : 100, splitTouched: true, splitSweeping: false });
    if (still) return;
    timers.timeout(() => { state.splitSweeping = true; state.split = 38; }, 900);
    timers.timeout(() => { state.splitSweeping = false; }, 3200);
  };

  state.demoCount = () => demo.terms.filter(term => term.on).length;
  state.demoStatus = () => demo.status === "loading" ? `Reading ${demo.input} from GitHub…`
    : demo.status === "error" ? demo.error
    : demo.status === "ready" ? demo.terms.length ? `${demo.terms.length} ${demo.terms.length === 1 ? "term gives" : "terms give"} ${demo.owner}/${demo.repo} away.` : `Nothing obvious found in the README of ${demo.owner}/${demo.repo}. Add a term to redact it.` : "";
  state.demoToggle = term => { term.on = !term.on; render(); };
  state.demoAdd = () => {
    const text = demo.add.trim();
    if (!text) return;
    const known = demo.terms.find(term => term.text.toLowerCase() === text.toLowerCase());
    if (known) known.on = true;
    else {
      const all = [source.readme, source.file?.text].filter(Boolean).join("\n");
      demo.terms.push({ text, kind: "Added by you", on: true, count: redactParts(all, [{ text, n: 1 }]).filter(part => part.n).length });
      number();
    }
    demo.add = "";
    render();
  };
  // Carries the repository and its terms into the form, through sign-in if needed.
  state.demoContinue = () => {
    if (demo.status !== "ready") return;
    let terms = demo.terms.filter(term => term.on).map(term => term.text).sort((a, b) => b.length - a.length).join("\n");
    for (const hint of termHints(terms) || []) terms = escapeTermLine(terms, hint.line);
    try {
      window.sessionStorage.setItem("github-access-draft", JSON.stringify({ path: "/anonymize", savedAt: Date.now(), addTerms: terms.split("\n").filter(Boolean), draft: { sourceUrl: `https://github.com/${demo.owner}/${demo.repo}` } }));
    } catch { /* Storage may be disabled: the form opens empty. */ }
  };
  state.on("dispose", () => { run++; controller?.abort(); });
}
