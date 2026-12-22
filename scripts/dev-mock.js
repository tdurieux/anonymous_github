/**
 * Mock server for local UI work on authenticated pages (dashboard, etc.).
 *
 * Serves the local `public/` folder exactly like scripts/dev-proxy.js, but
 * instead of proxying the API to the live site it answers the user-facing
 * endpoints with fixture data. No database, no GitHub login required.
 *
 *   node scripts/dev-mock.js          # default port 4002
 *   PORT=5000 node scripts/dev-mock.js
 *
 * The fixtures deliberately include awkward records (expired, error,
 * stuck download, legacy record without an id, conference tag, unlimited
 * quota) so the dashboard's edge cases can be checked visually.
 */

const path = require("path");
const fs = require("fs");
const express = require("express");

const PORT = parseInt(process.env.PORT || "4002", 10);
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const manifestPath = path.join(PUBLIC_DIR, "asset-manifest.json");

function asset(name) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    return manifest[name] || name;
  } catch {
    return name;
  }
}

function indexHtml() {
  return fs
    .readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf-8")
    .replace("__CORE_JS__", asset("core.min.js"))
    .replace("__VENDOR_JS__", asset("vendor.min.js"))
    .replace("__MERMAID_JS__", asset("mermaid.min.js"))
    .replace("__BASE_CSS__", asset("base.min.css"));
}

// ---- Fixtures --------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const ahead = (days) => new Date(Date.now() + days * DAY).toISOString();

const opts = (extra) =>
  Object.assign(
    { terms: [], expirationMode: "never", update: false, page: false },
    extra || {}
  );

const repositories = [
  {
    repoId: "anonymous_github-C72C",
    status: "ready",
    anonymizeDate: ago(3),
    lastView: ago(1),
    pageView: 15,
    conference: "FSE25",
    source: { fullName: "tdurieux/anonymous_github", branch: "main", commit: "c40da900ab12" },
    options: opts({ expirationMode: "redirect", expirationDate: ahead(420), update: true, page: true }),
  },
  {
    repoId: "840c8c57-3c32-451e-bf12-0e20be300389",
    status: "ready",
    anonymizeDate: ago(120),
    lastView: ago(0.2),
    pageView: 596460,
    source: { fullName: "tdurieux/anonymous_github", branch: "main", commit: "f817a29a0000" },
    options: opts({ update: true }),
  },
  {
    // Removed link with a single view: shows the singular unit in the Removed tab.
    repoId: "icse24-artifact-7B1D",
    status: "removed",
    anonymizeDate: ago(700),
    lastView: ago(640),
    pageView: 1,
    source: { fullName: "tdurieux/icse24-artifact", branch: "main", commit: "9e1b44c20000" },
    options: opts(),
  },
  {
    repoId: "JarSift",
    status: "expired",
    anonymizeDate: ago(560),
    lastView: ago(30),
    pageView: 72,
    conference: "FSE25",
    source: { fullName: "Cornul11/JarSift", commit: "035adc67ffff" },
    options: opts({ expirationMode: "remove", expirationDate: ago(9) }),
  },
  {
    repoId: "b4751b8e-6139-4a94-84f8-646106435809",
    status: "error",
    statusMessage: "branch_not_found",
    anonymizeDate: ago(1990),
    pageView: 0,
    source: { fullName: "tdurieux/anonymous_github", branch: "master", commit: "a5b0c7c3aaaa" },
    options: opts({ update: true }),
  },
  {
    repoId: "runtime-repair-experiments-very-long-identifier-2ff4",
    status: "ready",
    anonymizeDate: ago(40),
    pageView: 5,
    conference: "International Conference on Software Engineering 2026 Artifact Track",
    source: { fullName: "Spirals-Team/runtime-repair-experiments", branch: "master", commit: "2ff4cdef1234" },
    options: opts({ expirationMode: "remove", expirationDate: ahead(1) , update: true }),
  },
  {
    repoId: "coauthored-repo-91AB",
    status: "ready",
    role: "coauthor",
    anonymizeDate: ago(12),
    pageView: 41,
    source: { fullName: "someone-else/paper-artifact", commit: "b5ab2e21dddd" },
    options: opts(),
  },
];

const pullRequests = [
  {
    pullRequestId: "5774",
    status: "ready",
    anonymizeDate: ago(2),
    lastView: ago(2),
    pageView: 9,
    source: { repositoryFullName: "vyperlang/vyper", pullRequestId: 3224 },
    options: opts(),
  },
  {
    pullRequestId: "436B",
    status: "download",
    anonymizeDate: ago(126),
    pageView: 12,
    source: { repositoryFullName: "lncapital/torq", pullRequestId: 307 },
    options: opts(),
  },
  {
    pullRequestId: "7CF7",
    status: "preparing",
    anonymizeDate: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    pageView: 0,
    source: { repositoryFullName: "Tiledesk/tiledesk-server", pullRequestId: 89 },
    options: opts(),
  },
  {
    // Legacy record without an identifier or options.
    status: "ready",
    pageView: 0,
    source: { repositoryFullName: "atmoz/sftp", pullRequestId: 357 },
  },
  {
    pullRequestId: "demo-pr",
    status: "removed",
    anonymizeDate: ago(1030),
    pageView: 319,
    source: { repositoryFullName: "tdurieux/anonymous_github", pullRequestId: 156 },
    options: opts(),
  },
];

const gists = [
  {
    gistId: "g-4f2a",
    status: "ready",
    anonymizeDate: ago(6),
    pageView: 3,
    source: { gistId: "a1b2c3d4e5f6a7b8c9d0" },
    options: opts({ expirationMode: "remove", expirationDate: ahead(90) }),
  },
];

const quota = {
  storage: { used: 5.6 * 1024 * 1024, total: 2 * 1024 * 1024 * 1024 },
  file: { used: 1381, total: 0 },
  repository: { used: 17, total: 20 },
};

// ---- Server ----------------------------------------------------------------

const app = express();

app.get(/^\/(script|css)\/(.+)\.([a-f0-9]{10})\.(min\.\w+|\w+)$/, (req, res, next) => {
  const filePath = path.join(PUBLIC_DIR, req.params[0], `${req.params[1]}.${req.params[3]}`);
  if (!fs.existsSync(filePath)) return next();
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(filePath);
});

const conferences = [
  {
    conferenceID: "FSE25",
    name: "Foundations of Software Engineering 2025",
    url: "https://conf.researchr.org/home/fse-2025",
    startDate: ago(400),
    endDate: ahead(30),
    status: "ready",
    options: opts({ page: true }),
    plan: { planID: "conference", name: "Conference", pricePerRepository: 0 },
    price: 12.5,
    nbRepositories: 2,
    repositories: repositories.slice(0, 4).map((r) => Object.assign({}, r, { addDate: ago(60) })),
  },
  {
    conferenceID: "ICSE26-AE",
    name: "ICSE 2026 Artifact Evaluation",
    url: "https://conf.researchr.org/home/icse-2026",
    startDate: ahead(10),
    endDate: ahead(120),
    status: "ready",
    options: opts(),
    plan: { planID: "free_conference", name: "Free", pricePerRepository: 0 },
    price: 0,
    nbRepositories: 0,
    repositories: [],
  },
  {
    conferenceID: "FSE23",
    name: "Foundations of Software Engineering 2023",
    url: "",
    startDate: ago(1200),
    endDate: ago(900),
    status: "expired",
    options: opts(),
    plan: { planID: "free_conference", name: "Free", pricePerRepository: 0 },
    price: 0,
    nbRepositories: 3,
    repositories: [],
  },
];

const plans = [
  { id: "free_conference", name: "Free", pricePerRepo: 0, storagePerRepo: -1, description: "<li><strong>Quota is deducted from user account</strong></li><li>No download</li><li>Conference dashboard</li>" },
  { id: "premium_conference", name: "Premium", pricePerRepo: 0.5, storagePerRepo: 500 * 8 * 1024, description: "<li>500 MB per repository</li><li>Repository download</li><li>Conference dashboard</li>" },
  { id: "unlimited_conference", name: "Unlimited", pricePerRepo: 3, storagePerRepo: 0, description: "<li><strong>Unlimited</strong> repository size</li><li>Repository download</li><li>Conference dashboard</li>" },
];

const stat = { nbRepositories: 41230, nbUsers: 9870, nbPageViews: 3120000, nbPullRequests: 1480 };
// Cumulative totals with uneven daily growth (weekday peaks), so the landing
// sparklines show real variation instead of identical bars.
const wave = (i, base) => Math.round(base * (1 + 0.6 * Math.sin(i / 1.3) + 0.3 * Math.cos(i / 4)));
const cumulative = (start, base) => {
  let total = start;
  return Array.from({ length: 60 }, (_, i) => (total += Math.max(0, wave(i, base))));
};
const repoSeries = cumulative(40000, 20);
const userSeries = cumulative(9500, 6);
const viewSeries = cumulative(3000000, 2000);
const prSeries = cumulative(1400, 1);
const history = Array.from({ length: 60 }, (_, i) => ({
  date: ago(59 - i),
  nbRepositories: repoSeries[i],
  nbUsers: userSeries[i],
  nbPageViews: viewSeries[i],
  nbPullRequests: prSeries[i],
}));

// ANON=1 serves the signed-out experience (landing page, FAQ) instead;
// ADMIN=1 (or a `mock_admin=1` cookie, for one browser context only) signs in
// as an administrator so /admin pages render.
app.get("/api/user", (req, res) =>
  process.env.ANON
    ? res.status(401).json({ error: "not_connected" })
    : res.json({ username: "tdurieux", photo: "https://avatars.githubusercontent.com/u/5577568?v=4", isAdmin: !!process.env.ADMIN || /(?:^|;\s*)mock_admin=1/.test(req.headers.cookie || "") })
);
// Local connection fixtures keep the account screens usable without GitHub.
app.get("/github/connections", (req, res) => res.json({
  appEnabled: true, appConnected: true, oauthEnabled: true, oauthConnected: true,
  installations: [], gistCount: 0, resources: [], csrf: "local-preview-only",
}));
app.get("/api/options", (req, res) => res.json({ MAX_REPO_SIZE: 8 * 1024, ANONYMIZATION_MASK: "XXXX", GITHUB_APP_ENABLED: true, GITHUB_OAUTH_ENABLED: true }));
app.get("/api/message", (req, res) => res.status(404).end());
app.get("/api/user/quota", (req, res) => res.json(quota));
app.get("/api/user/anonymized_repositories", (req, res) => res.json(repositories));
app.get("/api/user/anonymized_pull_requests", (req, res) => res.json(pullRequests));
app.get("/api/user/anonymized_gists", (req, res) => res.json(gists));
// The dashboard summary API (src/server/routes/dashboard-summary.ts) over the
// same fixtures: status keys, attention, type/status/search filters and sort.
// A `mock_dashboard_delay=<ms>` cookie holds each answer, so the loading and
// reloading states (first load, tab switch, search) can be checked.
const summaryItems = () => [
  ...repositories.map((r) => ({ ...r, _type: "repo", _id: r.repoId, _label: r.source?.fullName, _source: r.source?.fullName })),
  ...pullRequests.map((p) => ({ ...p, _type: "pr", _id: p.pullRequestId || "", _label: `${p.source.repositoryFullName}#${p.source.pullRequestId}`, _source: `${p.source.repositoryFullName}#${p.source.pullRequestId}` })),
  ...gists.map((g) => ({ ...g, _type: "gist", _id: g.gistId, _label: `Gist ${g.gistId}`, _source: g.source?.gistId })),
].map((item) => {
  const expired = item.status === "ready" && item.options && item.options.expirationMode !== "never" && item.options.expirationDate && new Date(item.options.expirationDate) <= new Date();
  const status = expired ? "expired" : item.status;
  const key = ["ready", "error"].includes(status) ? status : ["expired", "expiring"].includes(status) ? "expired" : ["removed", "removing"].includes(status) ? "removed" : "progress";
  const since = item.anonymizeDate || item.lastView;
  const attention = status === "error" || !item._id || (key === "progress" && !!since && new Date(since) < new Date(Date.now() - 2 * 3600000));
  return { ...item, status, _statusKey: key, _attention: attention };
});
app.get("/api/user/dashboard", (req, res) => {
  const all = summaryItems();
  const statuses = String(req.query.statuses || "ready,progress,error,expired").split(",");
  const q = String(req.query.q || "").trim().toLowerCase();
  const sort = String(req.query.sort || "-anonymizeDate");
  const field = sort.replace(/^-/, ""), dir = sort.startsWith("-") ? -1 : 1;
  const value = (item) => field.split(".").reduce((o, k) => (o == null ? o : o[k]), item);
  const filtered = all.filter((item) => statuses.includes(item._statusKey)
    && (!["repo", "pr", "gist"].includes(req.query.type) || item._type === req.query.type)
    && (req.query.attention !== "true" || item._attention)
    && (!q || [item._id, item._label, item._source, item.conference].some((v) => String(v || "").toLowerCase().includes(q))));
  filtered.sort((a, b) => { const x = value(a) ?? "", y = value(b) ?? ""; return (x > y ? 1 : x < y ? -1 : 0) * dir; });
  const items = filtered.map(({ _id, _source, _statusKey, _attention, ...item }) => item);
  const delayMs = Number((/(?:^|;\s*)mock_dashboard_delay=(\d+)/.exec(req.headers.cookie || "") || [])[1] || 0);
  global.setTimeout(() => res.json({ items, cursor: null, total: all.length, attention: all.filter((i) => i._attention).length, filtered: filtered.length }), delayMs);
});
// The landing picker: repositories the GitHub App can read.
app.get("/api/user/all_repositories", (req, res) => res.json(["jsmith/robust-repair", "jsmith/thesis-code", "tdurieux/anonymous_github", "acme-lab/benchmarks"].map((fullName, i) => ({ id: "r" + i, fullName }))));
app.get("/api/user/default", (req, res) =>
  res.json({ terms: ["Jane Smith", "MIT CSAIL", "jsmith"], options: { link: true, image: true, pdf: true, notebook: true, loc: true, page: false, update: false, mode: "GitHubStream", expirationMode: "remove" } })
);
app.post("/api/user/default", (req, res) => res.json({}));
// Conference review packages (billing enabled), mirroring src/core/billing/config.ts.
// Served only with a `mock_billing=1` cookie so the other screens keep the
// billing-disabled experience.
const GiB = 1024 ** 3;
const conferenceTiers = [
  { id: "conference_workshop", name: "Workshop", repositories: 25, storage: 10 * GiB, amount: 14900 },
  { id: "conference", name: "Conference", repositories: 100, storage: 50 * GiB, amount: 49000 },
  { id: "conference_large", name: "Large conference", repositories: 400, storage: 200 * GiB, amount: 149000 },
];
const billingOn = (req) => /(?:^|;\s*)mock_billing=1/.test(req.headers.cookie || "");
app.get("/api/conferences/plans", (req, res) => res.json(billingOn(req)
  ? conferenceTiers.map((t) => ({ id: t.id, name: t.name, pricePerRepo: 0, storagePerRepo: t.storage, repositories: t.repositories, description: `<li>Up to ${t.repositories} repositories</li><li>Up to 180 days</li><li>Prepaid at checkout</li>` }))
  : plans));
app.get("/api/billing/", (req, res) => billingOn(req)
  ? res.json({ enabled: true, csrf: "local-preview-only", checkoutEnabled: true, freeExpirationMonths: 5, grants: [], purchases: [], repositories: [], portal: false, allowance: null,
      plans: conferenceTiers.map((t) => ({ id: t.id, name: t.name, description: "", repositories: t.repositories, storage: t.storage, amount: t.amount, currency: "eur" })) })
  : res.status(404).json({ error: "not mocked: /api/billing/" }));
app.get("/api/conferences/", (req, res) => res.json(conferences));
app.get("/api/conferences/:id", (req, res) => {
  const c = conferences.find((x) => x.conferenceID === req.params.id);
  return c ? res.json(c) : res.status(404).json({ error: "conf_not_found" });
});
// Explorer fixture: anonymous_github-C72C has a tiny file tree; "missing-repo"
// returns the same error the live site gives for a deleted repository.
const explorerFiles = {
  "": [
    { name: "src", path: "" },
    { name: "docs", path: "" },
    { name: "README.md", path: "", size: 640, sha: "a1" },
    { name: "LICENSE", path: "", size: 1070, sha: "a2" },
    { name: "requirements.txt", path: "", size: 40, sha: "a3" },
  ],
  src: [
    { name: "utils", path: "src" },
    { name: "train.py", path: "src", size: 900, sha: "b1" },
  ],
  "src/utils": [{ name: "data.py", path: "src/utils", size: 300, sha: "c1" }],
  docs: [
    { name: "REPRODUCING.md", path: "docs", size: 3400, sha: "d1" },
    { name: "NOTES.md", path: "docs", size: 120, sha: "d2" },
  ],
};
// A long guide (h1-h3, a redacted heading) for the Markdown outline, and a short
// note with two headings, which shows no outline.
const reproducingGuide = [
  "# Reproducing the results",
  "",
  "This guide walks through every experiment in the paper by XXXX-1, from a clean machine to the numbers in Table 2. Each step lists the command, how long it takes on one GPU, and what the output should look like.",
  "",
  "## Requirements",
  "",
  "A Linux machine with Python 3.11, 32 GB of RAM and one GPU with at least 16 GB of memory. The scripts also run on CPU, about twenty times slower.",
  "",
  "### Python packages",
  "",
  "```bash\npip install -r requirements.txt\n```",
  "",
  "### Datasets",
  "",
  "The three datasets are mirrored on Zenodo. `scripts/fetch.sh` downloads them into `data/` and checks their hashes; nothing else needs a network connection.",
  "",
  "## Training",
  "",
  "Training reads `configs/base.yaml`. The defaults reproduce the main model; the ablations override one key each.",
  "",
  "```bash\npython src/train.py --config configs/base.yaml --seed 1\n```",
  "",
  "A full run takes about six hours. Checkpoints are written to `out/checkpoints/` every epoch, so an interrupted run resumes where it stopped.",
  "",
  "### Seeds",
  "",
  "The paper reports the mean of five seeds (1 to 5). Pass `--seed` to choose one; `scripts/sweep.sh` runs all five in sequence.",
  "",
  "## Evaluation",
  "",
  "`src/evaluate.py` loads a checkpoint and writes one JSON line per benchmark task to `out/results.jsonl`. The aggregate table is built from that file.",
  "",
  "| Benchmark | Tasks | Time |",
  "| --- | --- | --- |",
  "| Defects4J | 395 | 40 min |",
  "| QuixBugs | 40 | 5 min |",
  "| Bears | 251 | 30 min |",
  "",
  "### Expected numbers",
  "",
  "Within one point of Table 2 on every benchmark. Larger gaps usually mean a different PyTorch version; see the troubleshooting section.",
  "",
  "## Results from XXXX-2 cluster",
  "",
  "The original runs used the XXXX-2 cluster. Their logs are in `logs/` so the numbers can be checked without retraining.",
  "",
  "## Troubleshooting",
  "",
  "**Out of memory.** Lower `batch_size` in the config; accuracy is unchanged down to 8.",
  "",
  "**Different numbers.** Check `pip freeze` against `requirements.lock`. Contact XXXX-1 through the conference system if the gap persists.",
  "",
  "## License",
  "",
  "Code under MIT, data under CC BY 4.0.",
  "",
].join("\n");

const explorerContent = {
  "README.md": "# DeepLearnUtils\n\nDeveloped by XXXX-1 at XXXX-2.\n\nUtilities for reproducing the paper's experiments. Every script in `src/` reads its configuration from `configs/` and writes results to `out/`, so a full run of the evaluation only needs the two commands below. The long sentence here checks the reading width of rendered Markdown.\n\n## Quick start\n\n```bash\n# maintained by XXXX-1\npip install -r requirements.txt\npython src/train.py --config configs/base.yaml\n```\n\n```mermaid\ngraph LR; XXXX-2 --> Paper\n```\n\n| Model | Accuracy |\n| --- | --- |\n| Baseline | 71.2 |\n| Ours | 78.9 |\n\nContact: XXXX-3\n",
  LICENSE: "MIT License\n\nCopyright (c) 2026 XXXX-1\n",
  "requirements.txt": "torch>=2.3\nnumpy\npyyaml\n",
  "src/train.py": '# Copyright 2026 XXXX-1, XXXX-2\nimport argparse\nimport yaml\n\nfrom utils.data import load_dataset\n\n\ndef main():\n    parser = argparse.ArgumentParser(description="Train the model")\n    parser.add_argument("--config", required=True)\n    args = parser.parse_args()\n    with open(args.config) as f:\n        config = yaml.safe_load(f)\n    dataset = load_dataset(config["data"])\n    print(f"Loaded {len(dataset)} examples")\n\n\nif __name__ == "__main__":\n    main()\n',
  "src/utils/data.py": "def load_dataset(path):\n    with open(path) as f:\n        return [line.strip() for line in f]\n",
  "docs/REPRODUCING.md": reproducingGuide,
  "docs/NOTES.md": "# Notes\n\nScratch notes.\n\n## Open questions\n\nNone yet.\n",
};
const EXPLORER_ID = "anonymous_github-C72C";
app.get("/api/repo/missing-repo/{*rest}", (req, res) =>
  res.status(404).json({ error: "repo_not_found" })
);
app.get(`/api/repo/${EXPLORER_ID}/options`, (req, res) =>
  res.json({
    url: null,
    download: true,
    lastUpdateDate: ago(3),
    anonymizedAt: ago(3),
    sourceCommitDate: ago(4),
    expirationDate: ahead(60),
    isAdmin: false,
    isOwner: true,
    hasWebsite: false,
    truncatedFolders: [],
    hasSubmodules: false,
  })
);
app.get(`/api/repo/${EXPLORER_ID}/files/counts`, (req, res) =>
  res.json({ "": 9, src: 2, "src/utils": 1, docs: 2 })
);
app.get(`/api/repo/${EXPLORER_ID}/files`, (req, res) =>
  res.json(explorerFiles[req.query.path || ""] || [])
);
app.get(`/api/repo/${EXPLORER_ID}/file/{*rest}`, (req, res) => {
  const file = req.params.rest.join("/");
  if (!(file in explorerContent)) return res.status(404).json({ error: "file_not_found" });
  res.type("text/plain").send(explorerContent[file]);
});

// Viewer gallery: a second explorer fixture with one file of every kind the
// reviewer view renders (PDF, image, SVG, video, notebook, CSV, binary, empty
// file, empty folder, and a file over the size limit). Binaries live in
// scripts/fixtures/explorer-gallery; content types follow the real file route.
const GALLERY_ID = "replication-package-5E1A";
const GALLERY_DIR = path.join(__dirname, "fixtures", "explorer-gallery");
const galleryPng = fs.readFileSync(path.join(GALLERY_DIR, "figures", "accuracy.png"));
const galleryNotebook = JSON.stringify({
  nbformat: 4, nbformat_minor: 5,
  metadata: { kernelspec: { name: "python3", display_name: "Python 3" }, language_info: { name: "python" } },
  cells: [
    { cell_type: "markdown", metadata: {}, source: ["# Results analysis\n", "\n", "Reproduces Table 2 and Figure 1 of the paper. Run the cells in order; the data is loaded from `results.csv`."] },
    { cell_type: "code", execution_count: 1, metadata: {}, outputs: [], source: ["import pandas as pd\n", "df = pd.read_csv(\"results.csv\")\n", "df.groupby(\"model\").accuracy.mean()"] },
    { cell_type: "code", execution_count: 2, metadata: {}, source: ["print(f\"{len(df)} runs by XXXX-1\")"], outputs: [{ output_type: "stream", name: "stdout", text: ["12 runs by XXXX-1\n"] }] },
    { cell_type: "code", execution_count: 3, metadata: {}, source: ["df.pivot_table(index=\"model\", values=[\"accuracy\", \"plausible\"]).round(1)"], outputs: [{ output_type: "execute_result", execution_count: 3, metadata: {}, data: {
      "text/html": ["<table border=\"1\" class=\"dataframe\"><thead><tr><th>model</th><th>accuracy</th><th>plausible</th></tr></thead><tbody><tr><th>Baseline</th><td>71.2</td><td>412.0</td></tr><tr><th>+ Aug.</th><td>74.0</td><td>447.0</td></tr><tr><th>Ours</th><td>78.9</td><td>503.0</td></tr></tbody></table>"],
      "text/plain": ["          accuracy  plausible\nBaseline      71.2      412.0\nOurs          78.9      503.0"] } }] },
    { cell_type: "markdown", metadata: {}, source: ["## Figure 1\n", "\n", "Accuracy of each configuration on the held-out split."] },
    { cell_type: "code", execution_count: 4, metadata: {}, source: ["ax = df.groupby(\"model\").accuracy.mean().plot.bar()\n", "ax.figure.savefig(\"figures/accuracy.png\")"], outputs: [{ output_type: "display_data", metadata: {}, data: { "image/png": galleryPng.toString("base64"), "text/plain": ["<Figure size 720x400 with 1 Axes>"] } }] },
  ],
}, null, 1);

// Table viewer fixtures (tables/): a per-seed results table, a TSV with dates and
// thousands separators, a table with redacted cells, a README with a Markdown
// results table, and a ~1 MB CSV for the viewer's timing. All deterministic.
const tableRng = (seed) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const tableFixtures = (() => {
  const rnd = tableRng(42);
  const models = [["Baseline", 71.2, 410], ["+ Aug.", 74.0, 447], ["+ Pretrain", 76.1, 471], ["Ours", 78.9, 503]];
  const perSeed = ["model,dataset,seed,accuracy,precision,recall,plausible"];
  for (const [model, acc, plaus] of models) for (const [dataset, shift] of [["Defects4J", 0], ["QuixBugs", 3.6]]) for (let seed = 1; seed <= 5; seed++) {
    const a = acc + shift + (rnd() - 0.5) * 0.8;
    perSeed.push([model, dataset, seed, a.toFixed(1), (a / 100 + 0.04 + (rnd() - 0.5) * 0.02).toFixed(3), (a / 100 - 0.03 + (rnd() - 0.5) * 0.02).toFixed(3),
      model === "+ Aug." && dataset === "QuixBugs" && seed === 3 ? "" : Math.round(plaus + shift * 8 + (rnd() - 0.5) * 10)].join(","));
  }
  const runs = ["date\tmodel\taccuracy\truntime_s\tdelta\tgpu_share"];
  const start = Date.UTC(2026, 2, 2);
  for (let day = 0; day < 14; day++) for (const [model, acc] of models.slice(1)) {
    const date = new Date(start + day * 86400000).toISOString().slice(0, 10);
    const a = acc - 4 + day * 0.32 + (rnd() - 0.5) * 0.9;
    runs.push([date, model, a.toFixed(1), Math.round(900 + rnd() * 900 + (model === "Ours" ? 400 : 0)).toLocaleString("en-US"), (rnd() - 0.4).toFixed(2), (40 + rnd() * 55).toFixed(1) + "%"].join("\t"));
  }
  const redacted = [
    "run,author,cluster,model,accuracy,notes",
    "1,XXXX-1,XXXX-2,Ours,78.7,first run",
    "2,XXXX-1,XXXX-2,Ours,79.1,",
    "3,XXXX-4,XXXX-2,Baseline,71.0,rerun by XXXX-4",
    "4,XXXX-4,XXXX-5,Baseline,71.4,",
    "5,XXXX-1,XXXX-5,+ Aug.,74.2,\"uses XXXX-3's split, seed 2\"",
  ];
  const large = ["run_id,date,model,dataset,seed,accuracy,f1,loss,latency_ms,coverage"];
  const datasets = ["Defects4J", "QuixBugs", "Bears", "BugsInPy", "ManyBugs"];
  let size = large[0].length + 1, id = 0;
  while (true) {
    const [model, acc] = models[id % 4];
    const dataset = datasets[Math.floor(id / 4) % 5];
    const a = acc - (datasets.indexOf(dataset) * 2.1) + (rnd() - 0.5) * 3;
    const row = [id + 1, new Date(start + Math.floor(id / 40) * 3600000).toISOString().slice(0, 16).replace("T", " "), model, dataset, (id % 10) + 1,
      a.toFixed(2), (a / 100 - 0.02).toFixed(3), (rnd() * 0.004).toExponential(2), '"' + Math.round(800 + rnd() * 2400).toLocaleString("en-US") + '"', (50 + rnd() * 50).toFixed(1) + "%"].join(",");
    if (size + row.length + 1 > 1000 * 1024) break;
    large.push(row); size += row.length + 1; id++;
  }
  return {
    "tables/per-seed.csv": perSeed.join("\n") + "\n",
    "tables/runs.tsv": runs.join("\n") + "\n",
    "tables/redacted.csv": redacted.join("\n") + "\n",
    "tables/benchmark-1mb.csv": large.join("\n") + "\n",
    "tables/README.md": "# Result tables\n\nAccuracy (%) on each benchmark, averaged over five seeds. Runs by XXXX-1 on the XXXX-2 cluster.\n\n"
      + "| Model | Defects4J | QuixBugs | Bears | Train time (h) |\n| --- | ---: | ---: | ---: | ---: |\n"
      + "| Baseline | 71.2 | 75.0 | 52.4 | 3.1 |\n| + Aug. | 74.0 | 78.1 | 55.0 | 3.4 |\n| + Pretrain | 76.1 | 80.2 | 58.7 | 6.2 |\n| XXXX-3 | 77.5 | 81.0 | 59.9 | 5.8 |\n| Ours | 78.9 | 82.5 | 61.2 | 6.0 |\n\n"
      + "`per-seed.csv` has the runs behind this table; `runs.tsv` tracks the nightly evaluation.\n",
  };
})();
const galleryText = {
  ...tableFixtures,
  "README.md": "# Replication package\n\nArtifact for *Learning Robust Repair Strategies from Developer Histories*, prepared by XXXX-1.\n\n| File | What it shows |\n| --- | --- |\n| `paper.pdf` | The submitted paper |\n| `analysis.ipynb` | Notebook that rebuilds Table 2 and Figure 1 |\n| `figures/` | Figures as PNG and SVG |\n| `demo/` | A short screen recording of a full run |\n\n![Accuracy](figures/accuracy.png)\n",
  "results.csv": "model,seed,accuracy,plausible\nBaseline,1,71.0,410\nBaseline,2,71.4,414\n+ Aug.,1,73.8,445\n+ Aug.,2,74.2,449\n+ Pretrain,1,76.0,470\n+ Pretrain,2,76.2,472\nOurs,1,78.7,501\nOurs,2,79.1,505\n",
  "figures/pipeline.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="200" viewBox="0 0 640 200" font-family="Inter, Arial, sans-serif" font-size="14"><rect width="640" height="200" fill="#ffffff"/><g fill="#eef6f4" stroke="#1f6f66" stroke-width="1.5"><rect x="20" y="70" width="150" height="60" rx="8"/><rect x="245" y="70" width="150" height="60" rx="8"/><rect x="470" y="70" width="150" height="60" rx="8"/></g><g fill="#1b1a18" text-anchor="middle"><text x="95" y="105">Mine histories</text><text x="320" y="105">Pretrain on edits</text><text x="545" y="105">Rank patches</text></g><g stroke="#6f6a61" stroke-width="1.5" marker-end="url(#a)"><line x1="172" y1="100" x2="240" y2="100"/><line x1="397" y1="100" x2="465" y2="100"/></g><defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#6f6a61"/></marker></defs></svg>\n',
  "analysis.ipynb": galleryNotebook,
  "logs/.gitkeep": "",
};
const galleryBinary = { "paper.pdf": "paper.pdf", "figures/accuracy.png": "figures/accuracy.png", "demo/demo.mp4": "demo/demo.mp4", "demo/demo.webm": "demo/demo.webm" };
// Deterministic bytes standing in for a model checkpoint.
const galleryCheckpoint = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) % 256));
const gallerySize = (name) =>
  galleryBinary[name] ? fs.statSync(path.join(GALLERY_DIR, galleryBinary[name])).size
    : name === "models/checkpoint.bin" ? galleryCheckpoint.length
    : name === "data/train.parquet" ? 312 * 1024 * 1024
    : Buffer.byteLength(galleryText[name] || "");
const galleryTree = {
  "": ["data", "demo", "figures", "logs", "models", "outputs", "tables", "README.md", "analysis.ipynb", "paper.pdf", "results.csv"],
  tables: ["README.md", "benchmark-1mb.csv", "per-seed.csv", "redacted.csv", "runs.tsv"],
  data: ["train.parquet"],
  demo: ["demo.mp4", "demo.webm"],
  figures: ["accuracy.png", "pipeline.svg"],
  logs: [".gitkeep"],
  models: ["checkpoint.bin"],
  outputs: [],
};
const galleryFiles = (dir) => (galleryTree[dir] || []).map((name, i) => {
  const full = (dir ? dir + "/" : "") + name;
  return full in galleryTree ? { name, path: dir } : { name, path: dir, size: gallerySize(full), sha: "g" + dir.length + i };
});
app.get(`/api/repo/${GALLERY_ID}/options`, (req, res) =>
  res.json({ url: null, download: true, lastUpdateDate: ago(5), anonymizedAt: ago(5), sourceCommitDate: ago(6), expirationDate: ahead(90), isAdmin: false, isOwner: false, hasWebsite: false, truncatedFolders: [], hasSubmodules: false })
);
app.get(`/api/repo/${GALLERY_ID}/files/counts`, (req, res) =>
  res.json({ "": 18, data: 1, demo: 2, figures: 2, logs: 1, models: 1, outputs: 0, tables: 5 })
);
app.get(`/api/repo/${GALLERY_ID}/files`, (req, res) => res.json(galleryFiles(req.query.path || "")));
app.get(`/api/repo/${GALLERY_ID}/file/{*rest}`, (req, res) => {
  const file = req.params.rest.join("/");
  if (req.query.download) res.attachment(path.basename(file));
  if (file === "data/train.parquet") return res.status(413).json({ error: "file_too_big" });
  if (file === "models/checkpoint.bin") return res.type("application/octet-stream").send(galleryCheckpoint);
  if (galleryBinary[file]) return res.sendFile(path.join(GALLERY_DIR, galleryBinary[file]));
  if (file in galleryText) {
    const mime = require("mime-types").lookup(file);
    return res.type(mime && !file.endsWith(".ts") ? mime : "text/plain").send(galleryText[file]);
  }
  res.status(404).json({ error: "file_not_found" });
});

// Anonymize workspace source: https://github.com/jsmith/robust-repair. The
// files carry the mock's default terms (Jane Smith, MIT CSAIL, jsmith) so the
// preview's redactions, its file viewer and the "Leave files unredacted"
// cases (a docs/ README, a bibliography) can be checked without GitHub.
// Same endpoints as src/server/routes/repository-private.ts.
const SOURCE = { owner: "jsmith", repo: "robust-repair", commit: "5be2a7c1d0e94f3b8a6c2d1e0f9a8b7c6d5e4f3a" };
const sourceText = {
  "README.md": "# Robust Repair\n\nCode and data for *Learning Robust Repair Strategies from Developer Histories* by Jane Smith (MIT CSAIL).\n\n![Overview](figures/overview.png)\n\n## Getting started\n\n```bash\ngit clone https://github.com/jsmith/robust-repair\npip install -r requirements.txt\npython src/train.py --config configs/base.yaml\n```\n\nThe full documentation is in [docs/](docs/README.md). Questions: open an issue or write to Jane Smith.\n\n## Layout\n\n| Folder | Content |\n| --- | --- |\n| `src/` | Training and evaluation code |\n| `paper/` | LaTeX sources of the paper |\n| `configs/` | Experiment configurations |\n",
  "docs/README.md": "# Documentation\n\nMaintained by Jane Smith at MIT CSAIL. See [usage](usage.md) for the command line.\n",
  "docs/usage.md": "# Usage\n\n```bash\npython src/train.py --config configs/base.yaml --seed 1\n```\n\nRuns from the jsmith cluster write to `out/`.\n",
  "src/train.py": "# Copyright 2026 Jane Smith, MIT CSAIL\n\"\"\"Train the repair model (contact: jsmith).\"\"\"\nimport argparse\n\nimport yaml\n\nfrom jsmith_utils import load_dataset\n\n\ndef main():\n    parser = argparse.ArgumentParser(description=\"Train the model\")\n    parser.add_argument(\"--config\", required=True)\n    parser.add_argument(\"--seed\", type=int, default=1)\n    args = parser.parse_args()\n    with open(args.config) as f:\n        config = yaml.safe_load(f)\n    dataset = load_dataset(config[\"data\"])\n    print(f\"Loaded {len(dataset)} examples for Jane Smith's run\")\n\n\nif __name__ == \"__main__\":\n    main()\n",
  "src/jsmith-utils/io.js": "// Helpers shared by the evaluation scripts. Author: Jane Smith <jane.smith@csail.mit.edu>\nconst fs = require(\"fs\");\n\n/** Reads one JSON object per line. */\nfunction readJsonLines(path) {\n  return fs.readFileSync(path, \"utf8\").split(\"\\n\").filter(Boolean).map((line) => JSON.parse(line));\n}\n\nmodule.exports = { readJsonLines, lab: \"MIT CSAIL\" };\n",
  "paper/main.tex": "\\documentclass{article}\n\\title{Learning Robust Repair Strategies from Developer Histories}\n\\author{Jane Smith \\\\ MIT CSAIL}\n\n\\begin{document}\n\\maketitle\n\n\\section{Introduction}\nWe build on our earlier work~\\cite{smith2024repair}, done at MIT CSAIL.\n\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n",
  "paper/refs.bib": "@inproceedings{smith2024repair,\n  title     = {Repairing Programs with Developer Histories},\n  author    = {Jane Smith and Ana Lopez},\n  booktitle = {Proceedings of ICSE},\n  year      = {2024},\n  note      = {MIT CSAIL}\n}\n",
  "results/per-seed.csv": "model,seed,accuracy,run_by\nBaseline,1,71.0,Jane Smith\nBaseline,2,71.4,Jane Smith\n+ Aug.,1,73.8,jsmith\n+ Aug.,2,74.2,jsmith\nOurs,1,78.7,MIT CSAIL\nOurs,2,79.1,MIT CSAIL\n",
  "configs/base.yaml": "# Base configuration (Jane Smith)\ndata: data/train.jsonl\nmodel: transformer-small\nseed: 1\noutput: /home/jsmith/out\n",
  "requirements.txt": "torch>=2.3\nnumpy\npyyaml\n",
  LICENSE: "MIT License\n\nCopyright (c) 2026 Jane Smith\n",
  // Long and nested names for the tree (wrapping, middle truncation, slots).
  "experiments/jsmith-ablations/2026-03/robust_repair_baseline_with_pretraining_and_augmentation_seed_1_jsmith_final.yaml": "seed: 1\nowner: jsmith\n",
  "experiments/jsmith-ablations/2026-03/notes-for-Jane Smith.md": "# Notes\n\nAblations run by Jane Smith.\n",
};
// figures/overview.png reuses the gallery image; data/train.csv is over the 1 MB preview limit.
const sourceBinary = ["figures/overview.png"];
const sourceTooBig = ["data/train.csv"];
const sourceAccess = (req, res) => {
  if (/^[0-9a-f]{6,40}$/i.test(String(req.query.commit || ""))) return true;
  res.status(400).json({ error: "invalid_commit_format" });
  return false;
};
const SOURCE_BASE = `/api/repo/${SOURCE.owner}/${SOURCE.repo}`;
app.get(SOURCE_BASE + "/", (req, res) => res.json({
  id: "mock-source-1", externalId: "gh_910001", repo: SOURCE.repo, owner: SOURCE.owner,
  hasPage: false, private: true, fullName: `${SOURCE.owner}/${SOURCE.repo}`, defaultBranch: "main", size: 2048,
}));
app.get(SOURCE_BASE + "/branches", (req, res) => res.json([
  { name: "main", commit: SOURCE.commit, readme: sourceText["README.md"] },
  { name: "camera-ready", commit: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b" },
]));
app.get(SOURCE_BASE + "/readme", (req, res) => res.type("text/plain").send(sourceText["README.md"]));
app.get(SOURCE_BASE + "/tree", (req, res) => {
  if (!sourceAccess(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  res.json({ files: [...Object.keys(sourceText), ...sourceTooBig].sort(), binaryFiles: sourceBinary, truncated: false });
});
app.get(SOURCE_BASE + "/file", (req, res) => {
  if (!sourceAccess(req, res)) return;
  const file = String(req.query.path || "");
  if (!file || file.split("/").some((part) => !part || part === "." || part === "..") || /[\\\0]/.test(file)) {
    return res.status(400).json({ error: "invalid_path" });
  }
  res.set("Cache-Control", "private, no-store");
  // MOCK_FILE_DELAY=ms holds the response so the loading state can be captured.
  global.setTimeout(() => {
    if (sourceTooBig.includes(file)) return res.status(413).json({ error: "file_too_big" });
    if (sourceBinary.includes(file)) return res.json({ binary: true, size: galleryPng.length });
    if (!(file in sourceText)) return res.status(404).json({ error: "file_not_found" });
    res.type("text/plain; charset=utf-8").send(sourceText[file]);
  }, Number(process.env.MOCK_FILE_DELAY || 150));
});
// Source URLs that fail, for the workspace's source error states:
//   jsmith/missing-repo      not found, or the GitHub App was not given access
//   acme-lab/restricted-tool the organization restricts third-party access
//   jsmith/slow-repo         never answers within a capture (loading state)
// plus a pull request and a gist that cannot be read.
const failingSources = { "jsmith/missing-repo": [404, "repo_not_found"], "acme-lab/restricted-tool": [403, "repo_access_limited"] };
app.get("/api/repo/:owner/:repo/{*rest}", (req, res, next) => {
  const name = `${req.params.owner}/${req.params.repo}`;
  if (name === "jsmith/slow-repo") return global.setTimeout(() => res.status(404).json({ error: "repo_not_found" }), 120000);
  const failure = failingSources[name];
  if (!failure) return next();
  res.status(failure[0]).json({ error: failure[1] });
});
app.get("/api/pr/jsmith/missing-repo/:id", (req, res) => res.status(404).json({ error: "pull_request_not_found" }));
app.get("/api/gist/source/:id", (req, res) => res.status(404).json({ error: "gist_not_found" }));
// Edit mode: one saved anonymization whose source loads, one whose source no longer does.
const editFixture = (repoId, fullName) => ({
  repoId, status: "ready", role: "owner", connection: "github-app", anonymizeDate: ago(12), coauthors: [],
  source: { type: "GitHubStream", fullName, branch: "main", commit: SOURCE.commit },
  options: opts({ terms: ["Jane Smith", "MIT CSAIL", "jsmith"], expirationDate: ahead(160) }),
});
app.get("/api/repo/robust-repair-preview", (req, res) => res.json(editFixture("robust-repair-preview", `${SOURCE.owner}/${SOURCE.repo}`)));
app.get("/api/repo/missing-repo-4F2A", (req, res) => res.json(editFixture("missing-repo-4F2A", "jsmith/missing-repo")));
// Use the production anonymizer for both sides of the visual comparison.
require("ts-node/register/transpile-only");
const { ContentAnonimizer } = require("../src/core/anonymize-utils");
const { isPreservedPath } = require("../src/core/preserve-files");
const fixtureOptions = { terms: ["Jane Smith", "MIT CSAIL", "jsmith"], image: true, link: true, repoName: "jsmith/robust-repair", branchName: "main", repoId: "robust-repair-preview" };
function anonymizeFixture(text, opt) {
  return new ContentAnonimizer({ ...opt, terms: isPreservedPath(opt.filePath, opt.preserveFiles) ? [] : opt.terms }).anonymize(text);
}
app.post("/api/anonymize-preview", express.json({ limit: "4mb" }), (req, res) => {
  const body = req.body || {}, opt = body.options || {};
  res.set("Cache-Control", "private, no-store");
  if (typeof body.content === "string") return res.json({ content: anonymizeFixture(body.content, opt) });
  if (Array.isArray(body.contents) && body.contents.every(c => typeof c === "string")) return res.json({ contents: body.contents.map(text => anonymizeFixture(text, opt)) });
  res.status(400).json({ error: "missing_content" });
});
// A reviewer repository generated from the exact source fixtures above.
const fixturePath = path => anonymizeFixture(path, { terms: fixtureOptions.terms });
const fixturePaths = [...Object.keys(sourceText), ...sourceBinary, ...sourceTooBig];
app.get("/api/repo/robust-repair-preview/options", (req, res) => res.json({ download: true, truncatedFolders: [], hasSubmodules: false }));
app.get("/api/repo/robust-repair-preview/files/counts", (req, res) => res.json({ "": fixturePaths.length }));
app.get("/api/repo/robust-repair-preview/files", (req, res) => {
  const dir = String(req.query.path || ""), entries = new Map();
  for (const sourcePath of fixturePaths) {
    const name = fixturePath(sourcePath);
    if (dir && !name.startsWith(dir + "/")) continue;
    const rest = dir ? name.slice(dir.length + 1) : name;
    const [first, ...nested] = rest.split("/");
    entries.set(first, nested.length ? { name: first, path: dir } : { name: first, path: dir, size: Buffer.byteLength(sourceText[sourcePath] || ""), sha: "fixture" });
  }
  res.json([...entries.values()]);
});
app.get("/api/repo/robust-repair-preview/file/{*rest}", (req, res) => {
  const sourcePath = fixturePaths.find(file => fixturePath(file) === req.params.rest.join("/"));
  if (sourceTooBig.includes(sourcePath)) return res.status(413).json({ error: "file_too_big" });
  if (sourceBinary.includes(sourcePath)) return res.type("png").send(galleryPng);
  if (!sourcePath) return res.status(404).json({ error: "file_not_found" });
  res.type("text/plain").send(anonymizeFixture(sourceText[sourcePath], { ...fixtureOptions, filePath: sourcePath }));
});

app.get("/api/repo/:id", (req, res) => {
  const r = repositories.find((x) => x.repoId === req.params.id) || repositories[0];
  res.json(r);
});
app.get("/api/stat", (req, res) => res.json(stat));
app.get("/api/stat/history", (req, res) => res.json(history));

// ---- Admin fixtures (ADMIN=1) ------------------------------------------------
// Shapes follow src/server/routes/admin.ts: list endpoints return raw Mongo
// documents, the user detail returns User.toJSON() with populated GitHub
// repositories, and queue jobs follow the /api/admin/queues response.

const HOUR = 60 * 60 * 1000;
const MB = 1024 * 1024;
const oid = (n) => "65f0c0de" + String(n).padStart(16, "0");

const adminUsers = [
  { n: 1, username: "tdurieux", email: "thomas@durieux.me", isAdmin: true, days: 2400, photo: "https://avatars.githubusercontent.com/u/5577568?v=4", repos: 17 },
  { n: 2, username: "alice-research", email: "alice@cs.example.edu", days: 30, repos: 3 },
  { n: 3, username: "bob-lab", email: "bob.lab@uni-example.de", days: 410, repos: 142 },
  { n: 4, username: "spammer-9000", email: "free.crypto.giveaway@mail.example", status: "banned", days: 12, repos: 0 },
  { n: 5, username: "noemail-user", email: null, days: 800, repos: 1 },
  { n: 6, username: "carol", email: "carol@example.org", status: "removed", days: 1500, repos: 0 },
  { n: 7, username: "a-very-long-github-username-for-layout-tests", email: "someone.with.a.really.long.address@department.faculty.university.example.ac.uk", days: 90, repos: 6 },
  { n: 8, username: "dmitri", email: "dmitri@example.ru", isAdmin: true, days: 5, repos: 2 },
].map((u) => ({
  _id: oid(u.n),
  username: u.username,
  emails: u.email ? [{ email: u.email, default: true, _id: oid(100 + u.n) }] : [],
  isAdmin: !!u.isAdmin,
  photo: u.photo || "https://avatars.githubusercontent.com/u/" + (1000 + u.n) + "?v=4",
  repositories: Array.from({ length: u.repos }, (_, i) => String(70000000 + u.n * 1000 + i)),
  status: u.status || "active",
  dateOfEntry: ago(u.days),
  accessTokenDates: u.status === "removed" ? {} : { github: ago(Math.min(u.days, 3)) },
  externalIDs: { github: String(1000 + u.n) },
  default: { terms: [], options: { expirationMode: "remove", update: false, image: true, pdf: true, notebook: true, link: true } },
  __v: 0,
}));

// Anonymized repositories as stored in Mongo (source.repositoryName, size.storage).
const adminRepo = (r) => ({
  _id: oid(200 + r.n),
  repoId: r.repoId,
  status: r.status,
  statusDate: r.statusDate || ago(r.days),
  statusMessage: r.statusMessage,
  anonymizeDate: ago(r.days),
  lastView: r.lastView,
  pageView: r.pageView || 0,
  owner: oid(r.owner || 1),
  coauthors: [],
  conference: r.conference,
  source: { type: "GitHubStream", branch: r.branch || "main", commit: r.commit || "c40da900ab12ef34", repositoryId: String(500000 + r.n), repositoryName: r.fullName },
  truncatedFolders: [],
  options: opts(Object.assign({ terms: r.terms || ["Jane Smith", "MIT CSAIL"] }, r.options)),
  dateOfEntry: ago(r.days),
  size: { storage: (r.storage || 0) * 8, file: r.files || 0 }, // stored in bits, like prod
  isReseted: false,
  __v: 0,
});
const adminRepos = [
  { n: 1, repoId: "anonymous_github-C72C", status: "ready", days: 3, lastView: ago(0.1), pageView: 1520, conference: "FSE25", fullName: "tdurieux/anonymous_github", storage: 48 * MB, files: 1381, options: { update: true, page: true } },
  { n: 2, repoId: "dl-benchmark-2026", status: "error", days: 0.5, owner: 2, fullName: "alice-research/dl-benchmark", statusMessage: "repository_too_big: The repository exceeds the maximum size of 8 GB (measured 11.4 GB across 214,331 files). Remove large assets (datasets, model checkpoints, LFS objects) from the branch or anonymize a smaller subfolder, then retry.", terms: ["Alice Martin"] },
  { n: 3, repoId: "JarSift", status: "expired", days: 560, lastView: ago(30), pageView: 72, conference: "FSE25", fullName: "Cornul11/JarSift", options: { expirationMode: "remove", expirationDate: ago(9) } },
  { n: 4, repoId: "fuzz-harness-7F21", status: "download", days: 0.01, owner: 3, fullName: "bob-lab/fuzz-harness", branch: "artifact-eval" },
  { n: 5, repoId: "old-paper-artifact", status: "removed", days: 1200, owner: 6, lastView: ago(900), pageView: 33, fullName: "carol/old-paper-artifact" },
  { n: 6, repoId: "runtime-repair-experiments-very-long-identifier-for-the-icse-artifact-track-2ff4", status: "ready", days: 40, owner: 7, lastView: ago(2), pageView: 5, conference: "ICSE26-AE", fullName: "a-very-long-github-username-for-layout-tests/runtime-repair-experiments", branch: "camera-ready-final-v2", storage: 3.2 * 1024 * MB, files: 48211, options: { update: true } },
  { n: 7, repoId: "crypto-airdrop", status: "removing", days: 12, owner: 4, fullName: "spammer-9000/crypto-airdrop", pageView: 4 },
  { n: 8, repoId: "graph-mining-A91B", status: "ready", days: 220, owner: 3, lastView: ago(14), pageView: 596460, fullName: "bob-lab/graph-mining", storage: 210 * MB, files: 3102, terms: [] },
  { n: 9, repoId: "b4751b8e-6139-4a94-84f8-646106435809", status: "error", days: 1990, owner: 5, fullName: "noemail-user/thesis-code", branch: "master", statusMessage: "branch_not_found" },
  { n: 10, repoId: "llm-eval-suite", status: "preparing", days: 0.002, owner: 8, fullName: "dmitri/llm-eval-suite" },
  { n: 11, repoId: "smart-contract-audit", status: "expiring", days: 365, owner: 2, lastView: ago(1), pageView: 210, conference: "FSE25", fullName: "alice-research/smart-contract-audit", storage: 12 * MB, files: 240, options: { expirationMode: "redirect", expirationDate: ago(0.1) } },
].map(adminRepo);

const withOwnerName = (r) => ({ ...r, ownerName: adminUsers.find((u) => u._id === r.owner)?.username });

// Repository.toJSON() as returned by /api/admin/users/:username/repos.
const repoView = (r) => ({
  repoId: r.repoId,
  options: r.options,
  coauthors: r.coauthors,
  conference: r.conference,
  anonymizeDate: r.anonymizeDate,
  status: r.status,
  statusMessage: r.statusMessage,
  lastView: r.lastView,
  pageView: r.pageView,
  size: r.status === "ready" ? r.size : { storage: 0, file: 0 },
  source: { repositoryID: r.source.repositoryId, fullName: r.source.repositoryName, commit: r.source.commit, branch: r.source.branch, type: r.source.type },
});

// Populated GitHub repositories on the user detail (Repository model).
const githubRepos = (u) =>
  u.repositories.slice(0, 40).map((id, i) => ({
    _id: oid(9000 + i),
    externalId: "gh_" + id,
    name: u.username + "/" + ["paper-artifact", "dataset-tools", "experiments", "website", "dotfiles", "replication-package-with-a-long-name"][i % 6] + (i >= 6 ? "-" + i : ""),
    url: "https://github.com/" + u.username,
    source: "github",
    hasPage: i % 4 === 0,
    branches: [],
    defaultBranch: "main",
    size: [120, 48213, 3, 980000, 0, 15400][i % 6],
    status: "ready",
    dateOfEntry: ago(30 + i),
    __v: 0,
  }));

const statusCounts = (rows, withStorage) => {
  const map = {};
  rows.forEach((r) => {
    const row = (map[r.status] = map[r.status] || { _id: r.status, count: 0 });
    row.count++;
    if (withStorage) row.storage = (row.storage || 0) + (r.size ? r.size.storage : 0);
  });
  return Object.values(map);
};
const page = (req, rows, withStorage) => {
  const counts = statusCounts(rows, withStorage);
  const sort = { [req.query.sort || "_id"]: req.query.direction === "asc" ? 1 : -1 };
  // Status flags filter like src/server/routes/admin.ts; counts stay global.
  const groups = { ready: ["ready"], error: ["error"], expired: ["expired", "expiring"], removed: ["removed", "removing"], preparing: ["preparing", "download"] };
  if (Object.keys(groups).some((k) => req.query[k] != null)) {
    const allowed = Object.keys(groups).filter((k) => req.query[k] == "true").flatMap((k) => groups[k]);
    if (allowed.length) rows = rows.filter((r) => allowed.includes(r.status));
  }
  const out = { query: {}, page: parseInt(req.query.page, 10) || 1, total: rows.length, sort, results: rows, statusCounts: counts };
  if (withStorage) out.totalSize = counts.reduce((t, c) => t + (c.storage || 0), 0);
  return out;
};

// Conferences as stored in Mongo (repositories are {id, addDate} refs).
const adminConferences = [
  { conferenceID: "FSE25", name: "Foundations of Software Engineering 2025", url: "https://conf.researchr.org/home/fse-2025", startDate: ago(400), endDate: ahead(30), status: "ready", plan: { planID: "premium_conference", pricePerRepository: 0.5, quota: { repository: 0, size: 500 * 8 * 1024, file: 0 } }, price: 12.5, repos: 25 },
  { conferenceID: "ICSE26-AE", name: "ICSE 2026 Artifact Evaluation", url: "https://conf.researchr.org/home/icse-2026", startDate: ahead(10), endDate: ahead(120), status: "preparing", plan: { planID: "unlimited_conference", pricePerRepository: 3, quota: { repository: 0, size: 0, file: 0 } }, price: 1260, repos: 420 },
  { conferenceID: "FSE23", name: "Foundations of Software Engineering 2023", url: "", startDate: ago(1200), endDate: ago(900), status: "expired", plan: { planID: "free_conference", pricePerRepository: 0 }, repos: 3 },
  { conferenceID: "MSR-WORKSHOP-ON-REPRODUCIBILITY-AND-OPEN-SCIENCE-2026", name: "International Workshop on Reproducibility, Replicability and Open Science in Mining Software Repositories", url: "https://example.org/msr-ros", startDate: ago(20), endDate: ahead(5), status: "error", plan: { planID: "free_conference", pricePerRepository: 0 }, repos: 0 },
].map((c, i) => ({
  _id: oid(300 + i),
  name: c.name,
  conferenceID: c.conferenceID,
  url: c.url,
  startDate: c.startDate,
  endDate: c.endDate,
  status: c.status,
  owners: [oid(1)],
  repositories: Array.from({ length: c.repos }, (_, j) => ({ id: oid(5000 + j), addDate: ago(j % 60), _id: oid(6000 + j) })),
  options: { expirationMode: "remove", expirationDate: c.endDate, update: false, image: true, pdf: true, notebook: true, link: true, page: false },
  dateOfEntry: c.startDate,
  plan: c.plan,
  price: c.price,
  billing: c.price ? { name: "Program Chairs", email: "chairs@example.org", country: "DE" } : undefined,
  __v: 0,
}));

// ---- Overview & performance

const overview = {
  system: {
    platform: "linux", arch: "x64", nodeVersion: "v22.11.0", uptime: 3 * 86400 + 7 * 3600 + 120,
    cpuCount: 8, cpuPercent: 37, loadAvg: [2.96, 2.41, 2.2],
    memTotal: 32 * 1024 * MB, memFree: 9.5 * 1024 * MB, memUsed: 22.5 * 1024 * MB, memPercent: 70,
    processRss: 612 * MB, processHeapUsed: 280 * MB, processHeapTotal: 350 * MB,
    diskTotal: 1000 * 1024 * MB, diskUsed: 912 * 1024 * MB, diskFree: 88 * 1024 * MB, diskPercent: 91, diskMount: "/",
  },
  repos: {
    total: 41230,
    statusBreakdown: [
      { _id: "ready", count: 30112, storage: 1.9e12 },
      { _id: "expired", count: 6200, storage: 0 },
      { _id: "removed", count: 3810, storage: 0 },
      { _id: "error", count: 920, storage: 0 },
      { _id: "download", count: 14, storage: 0 },
      { _id: "preparing", count: 6, storage: 0 },
      { _id: "expiring", count: 120, storage: 2e9 },
      { _id: "removing", count: 48, storage: 0 },
    ],
    totalStorage: 1.902e12,
    recentErrors24h: 17,
    activeRepos24h: 2310,
    newRepos24h: 64,
  },
  users: { total: 9870, newUsers24h: 23 },
  conferences: { total: adminConferences.length },
  queues: {
    download: { waiting: 12, active: 4, completed: 1840, failed: 7, delayed: 2 },
    remove: { waiting: 0, active: 1, completed: 310, failed: 0, delayed: 0 },
    cache: { waiting: 230, active: 2, completed: 9120, failed: 41, delayed: 0 },
  },
  errors: { last24h: 312, severity: { error: 41, warn: 118, info: 153 } },
  // Same daily rows as the landing stats, last 30 days only.
  history: history.slice(-30),
};

const LATENCY_BUCKETS = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const metricRow = (service, metric, route, method, count, avgMs, p95, p99, extra) =>
  Object.assign({
    metric, route, method, count, sumMs: count * avgMs, bytes: 0, aborted: 0, errors: 0, slow: 0,
    buckets: LATENCY_BUCKETS.map((b, i) => (b >= avgMs && i < 6 ? Math.round(count / 6) : 0)).concat([0]),
    service, avgMs, p95UpperMs: p95, p99UpperMs: p99,
  }, extra || {});
const instance = (name, service, extra) => Object.assign({
  instance: name, service, sampledAt: Date.now() - 8000, uptime: 86400, cpuPercent: 12.4,
  memoryLimitBytes: 2048 * MB, memory: { rss: 410 * MB, heapTotal: 300 * MB, heapUsed: 220 * MB, external: 30 * MB, arrayBuffers: 4 * MB },
  activeRequests: 3, sockets: { descriptors: 42, established: 38, closeWait: 0, listening: 1, truncated: false },
  workers: null, eventLoop: { utilization: 0.21, p95Ms: 18.2, maxMs: 64 }, droppedMetrics: 0, droppedBatches: 0, lastFlushAt: Date.now() - 8000,
}, extra || {});
const performanceFor = (minutes) => {
  const windowMinutes = minutes === 60 ? 60 : 15;
  const scale = windowMinutes / 15;
  const n = (v) => Math.round(v * scale);
  const now = Math.floor(Date.now() / 60000) * 60000;
  const instances = [
    instance("api:anon-api-7c9d4", "api"),
    instance("api:anon-api-b21fe", "api", { cpuPercent: 88.6, eventLoop: { utilization: 0.83, p95Ms: 142.7, maxMs: 910 }, activeRequests: 57 }),
    instance("streamer:anon-streamer-0", "streamer", { memory: { rss: 1780 * MB, heapTotal: 900 * MB, heapUsed: 700 * MB, external: 600 * MB, arrayBuffers: 500 * MB },
      sockets: { descriptors: 210, established: 180, closeWait: 6, listening: 1, truncated: false }, workers: { running: 4, waiting: 11, reservedBytes: 640 * MB } }),
    instance("streamer:anon-streamer-1", "streamer", { sampledAt: Date.now() - 70000, sockets: null, workers: { running: 0, waiting: 0, reservedBytes: 0 }, droppedBatches: 2, droppedMetrics: 130 }),
  ];
  return {
    available: true,
    generatedAt: Date.now(),
    windowMinutes,
    instances,
    routes: [
      metricRow("streamer", "request", "/api/repo/:repoId/file/:path", "GET", n(18230), 240, 1000, 5000, { bytes: n(9.1e9), aborted: n(41), errors: n(3), slow: n(88), firstByteCount: n(18100), firstByteP95UpperMs: 500 }),
      metricRow("api", "request", "/api/repo/:repoId/files", "GET", n(9120), 85, 250, 1000, { firstByteCount: n(9120), firstByteP95UpperMs: 250 }),
      metricRow("api", "request", "/api/repo/:repoId/zip", "GET", n(37), 18400, 30000, null, { bytes: n(4.2e9), aborted: n(9), slow: n(31), firstByteCount: n(37), firstByteP95UpperMs: 2500 }),
      metricRow("api", "request", "/api/admin/overview", "GET", n(30), 410, 1000, 1000, { firstByteCount: n(30), firstByteP95UpperMs: 1000 }),
      metricRow("api", "request", "/api/repo/:repoId/refresh", "POST", n(12), 3100, 10000, 10000, { errors: n(4), firstByteCount: 0, firstByteP95UpperMs: null }),
      metricRow("api", "request", "/api/user", "GET", n(5400), 6, 10, 50, { firstByteCount: n(5400), firstByteP95UpperMs: 10 }),
    ].sort((a, b) => b.sumMs - a.sumMs),
    stages: [
      metricRow("streamer", "repository", "all", "all", n(18230), 4, 10, 50),
      metricRow("streamer", "authorization", "all", "all", n(18230), 2, 10, 10),
      metricRow("streamer", "upstream", "all", "all", n(2100), 620, 2500, 10000, { errors: n(12) }),
      metricRow("streamer", "cache_lookup", "all", "all", n(18230), 3, 10, 50),
      metricRow("streamer", "cache_fill", "all", "all", n(2100), 140, 500, 1000),
      metricRow("streamer", "worker_wait", "all", "all", n(1600), 380, 2500, 5000),
      metricRow("streamer", "anonymize", "all", "all", n(2100), 55, 250, 500),
      metricRow("streamer", "source_hit", "all", "all", n(16130), 0, 10, 10),
      metricRow("streamer", "source_miss", "all", "all", n(2100), 0, 10, 10),
      metricRow("streamer", "first_byte", "/api/repo/:repoId/file/:path", "GET", n(18100), 90, 500, 1000),
    ],
    series: Array.from({ length: windowMinutes }, (_, i) => ({
      minute: now - (windowMinutes - 1 - i) * 60000,
      requests: 900 + Math.round(400 * Math.sin(i / 2)), aborted: i % 5 === 0 ? 3 : 0, errors: i === 7 ? 4 : 0, sumMs: 90000 + i * 1200,
    })),
    runtimeSeries: instances.flatMap((s) => Array.from({ length: windowMinutes * 4 }, (_, i) => ({
      instance: s.instance, service: s.service, sampledAt: Date.now() - i * 15000,
      rss: s.memory.rss * (1 + 0.2 * Math.sin(i / 5)), heapUsed: s.memory.heapUsed, external: s.memory.external,
      cpuPercent: s.cpuPercent, loopP95Ms: s.eventLoop.p95Ms, sockets: s.sockets ? s.sockets.descriptors : null,
      closeWait: s.sockets ? s.sockets.closeWait : null, waiting: s.workers ? s.workers.waiting : 0, reservedBytes: s.workers ? s.workers.reservedBytes : 0,
    }))),
    latencyBucketsMs: LATENCY_BUCKETS,
    percentileNote: "Percentiles are histogram bucket upper bounds; null means no samples or above 60s.",
  };
};

// ---- Queues
// Jobs mirror /api/admin/queues: BullMQ job.asJSON() with data, failedReason,
// stacktrace and returnvalue restored to their parsed values.

const QUEUES = [
  { key: "download", label: "Download", counts: { waiting: 12, active: 4, completed: 1840, failed: 7, delayed: 2 }, paused: false, workers: 2, concurrency: 4, completed24h: 1712, failed24h: 9 },
  { key: "remove", label: "Remove", counts: { waiting: 0, active: 1, completed: 310, failed: 0, delayed: 0 }, paused: false, workers: 1, concurrency: 1, completed24h: 44, failed24h: 0 },
  { key: "cache", label: "Cache cleanup", counts: { waiting: 230, active: 2, completed: 9120, failed: 41, delayed: 0 }, paused: true, workers: 0, concurrency: null, completed24h: 0, failed24h: 0 },
];
const job = (state, repoId, j) => {
  const ts = Date.now() - (j.ageMin || 1) * 60000;
  const out = {
    id: j.id || repoId,
    name: repoId,
    data: { repoId },
    opts: { attempts: 3, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 1000, removeOnFail: 1000 },
    progress: j.progress === undefined ? 0 : j.progress,
    attemptsMade: j.attemptsMade || 0,
    attemptsStarted: j.attemptsMade || 0,
    stalledCounter: 0,
    timestamp: ts,
    processedOn: state === "waiting" || state === "delayed" ? undefined : ts + 2000,
    finishedOn: state === "completed" || state === "failed" ? ts + 2000 + (j.durationMs || 4200) : undefined,
    failedReason: j.failedReason,
    stacktrace: j.stacktrace || [],
    returnvalue: state === "completed" ? null : undefined,
    _state: state,
  };
  if (state === "delayed") out.delayUntil = ts + 5 * 60000;
  return out;
};
const queueJobs = {
  download: [
    job("active", "fuzz-harness-7F21", { ageMin: 2, progress: { status: "get_files", percent: 42 } }),
    job("active", "llm-eval-suite", { ageMin: 0.5, progress: { status: "anonymize" } }),
    job("active", "runtime-repair-experiments-very-long-identifier-for-the-icse-artifact-track-2ff4", { ageMin: 9, progress: 87 }),
    job("waiting", "graph-mining-A91B", { ageMin: 1 }),
    job("waiting", "smart-contract-audit", { ageMin: 3 }),
    job("delayed", "dl-benchmark-2026", { ageMin: 4, attemptsMade: 1 }),
    job("failed", "b4751b8e-6139-4a94-84f8-646106435809", { ageMin: 50, attemptsMade: 3, durationMs: 31000,
      failedReason: "branch_not_found: the branch 'master' does not exist in noemail-user/thesis-code (GitHub returned 404 Not Found for GET /repos/noemail-user/thesis-code/branches/master)",
      stacktrace: [
        "AnonymousError: branch_not_found\n    at GitHubStream.getBranchCommit (/app/build/core/source/GitHubStream.js:212:19)\n    at async Repository.updateIfNeeded (/app/build/core/Repository.js:488:27)\n    at async Repository.anonymize (/app/build/core/Repository.js:531:9)\n    at async default (/app/build/queue/processes/downloadRepository.js:41:9)\n    at async Worker.processJob (/app/node_modules/bullmq/dist/cjs/classes/worker.js:463:28)",
        "AnonymousError: branch_not_found\n    at GitHubStream.getBranchCommit (/app/build/core/source/GitHubStream.js:212:19)",
      ] }),
    job("failed", "dl-benchmark-2026-retry", { ageMin: 300, attemptsMade: 1, failedReason: "repository_too_big" }),
    job("completed", "anonymous_github-C72C", { ageMin: 15, progress: { status: "ready", percent: 100 }, durationMs: 12800 }),
    job("completed", "JarSift", { ageMin: 120, durationMs: 640 }),
  ],
  remove: [
    job("active", "crypto-airdrop", { ageMin: 1 }),
    job("completed", "old-paper-artifact", { ageMin: 2000, durationMs: 230 }),
  ],
  cache: [],
};
const metricsPoints = (queue, range) => {
  const minutes = { "1h": 60, "6h": 360, "24h": 1440, "7d": 10080 }[range] || 60;
  const now = Math.floor(Date.now() / 60000) * 60000;
  const quiet = queue === "cache"; // paused queue: flat zero line
  return Array.from({ length: minutes }, (_, i) => {
    const t = now - (minutes - 1 - i) * 60000;
    const completed = quiet ? 0 : Math.max(0, Math.round(2 + 2 * Math.sin(i / 17) + (i % 37 === 0 ? 9 : 0)));
    const failed = quiet ? 0 : i % 53 === 0 ? 2 : 0;
    return { ts: t, completed, failed, avgMs: completed + failed ? 1800 + (i % 13) * 250 : 0 };
  });
};

// ---- Errors: synthetic records grouped by the real buildIssues() (scripts/fixtures/error-issues.js).
// Cookie mock_errors=empty|offline|loading|history simulates the other states.
const errorFixtures = require("./fixtures/error-issues");
const errorFixture = errorFixtures.errorFixture({ repos: ["anonymous_github-C72C", "dl-benchmark-2026", "graph-mining-A91B", "smart-contract-audit"], users: [oid(1), oid(2)],
  owners: { "anonymous_github-C72C": oid(1), "dl-benchmark-2026": oid(2), "graph-mining-A91B": oid(3), "smart-contract-audit": oid(2) } });
const errorEntries = errorFixtures.historyEntries(errorFixture);
const issueStates = new Map();
const logsFixtures = require("./fixtures/logs");
// Rebuilt each minute so the newest synthetic records stay recent and Live mode has rows to tail.
let logCache = { at: 0, rows: [] };
const logRows = () => { if (Date.now() - logCache.at > 60000) logCache = { at: Date.now(), rows: logsFixtures.logsFixture(errorFixture) }; return logCache.rows; };
const errorScenario = (req) => (/(?:^|;\s*)mock_errors=(\w+)/.exec(req.headers.cookie || "") || [])[1] || "";
const errorStats = (() => {
  const hourNow = Math.floor(Date.now() / HOUR) * HOUR;
  const buckets = Array.from({ length: 24 }, (_, i) => {
    const spike = i === 20 ? 6 : 1; // an incident a few hours ago
    return { hour: hourNow - (23 - i) * HOUR + HOUR, error: Math.round((1 + (i % 4)) * spike), warn: 3 + (i % 6), info: i % 3 === 0 ? 0 : 8 + (i % 5) };
  });
  const severity = { error: 0, warn: 0, info: 0 };
  buckets.forEach((b) => { severity.error += b.error; severity.warn += b.warn; severity.info += b.info; });
  const last24h = severity.error + severity.warn + severity.info;
  return { available: true, last24h, prev24h: Math.round(last24h * 0.74), severity, unique: { error: 7, warn: 4, info: 3 }, buckets, dropped: 12 };
})();

const adminTokens = [
  { id: oid(700), name: "ci-deploy", createdAt: ago(200), lastUsedAt: ago(0.01) },
  { id: oid(701), name: "local laptop (never used)", createdAt: ago(3) },
];

const ok = (req, res) => res.json({ ok: true });
app.get("/api/admin/overview", (req, res) => res.json(overview));
app.get("/api/admin/performance", (req, res) => res.json(performanceFor(Number(req.query.minutes))));
// Shape of GET /api/admin/cache (cacheMetricsReport + blob-cache stats()).
const CACHE_BUCKETS = [0.1, 1, 10, 100, 1000, 10000];
const cacheRow = (name, traffic, count, bytes, msEach, bucket) => {
  const row = { name, traffic, count, bytes, ms: msEach * count };
  for (let i = 0; i <= CACHE_BUCKETS.length; i++) row["b" + i] = i === bucket ? Math.ceil(count * 0.9) : i === bucket + 1 ? Math.floor(count * 0.1) : 0;
  return row;
};
const cacheFor = (minutes) => {
  const k = ({ 15: 0.25, 60: 1, 1440: 18, 10080: 110 })[minutes] || 1;
  const n = (v) => Math.max(1, Math.round(v * k));
  return {
    available: true, windowMinutes: [15, 60, 1440, 10080].includes(minutes) ? minutes : 60, sampledAt: Date.now() - 6000, lastFlush: Date.now() - 6000, dropped: 0,
    enabled: true, filesystemSupported: true, latencyBucketsMs: CACHE_BUCKETS,
    source: { blobs: 18240, originalBytes: 61.2 * 1024 * MB, storedBytes: 19.4 * 1024 * MB, allocatedBytes: 21.7 * 1024 * MB, activeReaders: 14, decisions: 0, reservedBytes: 96 * MB, budgetBytes: 50 * 1024 * MB, maxObjectBytes: 32 * MB, oldestAccess: Date.now() - 21 * DAY },
    results: { blobs: 5210, originalBytes: 3.1 * 1024 * MB, storedBytes: 0.9 * 1024 * MB, allocatedBytes: 1.1 * 1024 * MB, activeReaders: 3, decisions: 40211, reservedBytes: 0, budgetBytes: 512 * MB, maxObjectBytes: 32 * MB, oldestAccess: Date.now() - 9 * DAY },
    rows: [
      cacheRow("compress", "file", n(210), n(210) * 48000, 7.8, 2),
      cacheRow("decision_hit", "file", n(8120), n(8120) * 62000, 0, 0),
      cacheRow("decision_miss", "file", n(640), n(640) * 54000, 0, 0),
      cacheRow("decompress", "file", n(7930), n(7930) * 61000, 0.31, 1),
      cacheRow("inspected_changed", "file", n(410), n(410) * 22000, 3.4, 2),
      cacheRow("inspected_unchanged", "file", n(230), n(230) * 18000, 1.1, 2),
      cacheRow("rewrite_changed", "file", n(410), n(410) * 22000, 47.9, 3),
      cacheRow("source_hit", "file", n(7710), n(7710) * 64000, 0, 0),
      cacheRow("source_miss", "file", n(1050), n(1050) * 71000, 0, 0),
      cacheRow("source_hit", "website", n(1320), n(1320) * 12000, 0, 0),
      cacheRow("source_miss", "website", n(88), n(88) * 15000, 0, 0),
      cacheRow("source_hit", "zip", n(36), n(36) * 4.1 * MB, 0, 0),
      cacheRow("source_bypass", "monitor", n(540), 0, 0, 0),
      cacheRow("result_fill", "background", n(120), n(120) * 21000, 12.5, 2),
    ],
  };
};
app.get("/api/admin/cache", (req, res) => res.json(cacheFor(Number(req.query.minutes))));
app.get("/api/admin/stats", (req, res) => res.json({
  statusBreakdown: overview.repos.statusBreakdown, totalStorage: overview.repos.totalStorage,
  recentErrors24h: overview.repos.recentErrors24h, totalUsers: overview.users.total, totalConferences: adminConferences.length,
}));
app.get("/api/admin/repos", (req, res) => {
  let rows = adminRepos;
  if (req.query.owner) {
    const u = adminUsers.find((x) => x.username === req.query.owner);
    rows = u ? rows.filter((r) => r.owner === u._id) : [];
  }
  if (req.query.conference) rows = rows.filter((r) => r.conference === req.query.conference);
  if (req.query.search) rows = rows.filter((r) => [r.repoId, r.source.repositoryName, r.conference].some((v) => String(v || "").toLowerCase().includes(String(req.query.search).toLowerCase())));
  res.json(page(req, rows.map(withOwnerName), true));
});
app.get("/api/admin/repos/:repoId", (req, res) => {
  const r = adminRepos.find((x) => x.repoId === req.params.repoId);
  if (!r) return res.status(404).json({ error: "repo_not_found" });
  const u = adminUsers.find((x) => x._id === r.owner);
  const jobs = Object.entries(queueJobs).flatMap(([queue, list]) => list.filter((j) => j.data?.repoId === r.repoId)
    .map((j) => ({ queue, id: j.id, state: j._state, failedReason: j.failedReason, timestamp: j.timestamp })));
  res.json({ ...withOwnerName(r), ownerInfo: u && { username: u.username, photo: u.photo, status: u.status, isAdmin: u.isAdmin }, jobs });
});
app.get("/api/admin/repos/:repoId/github", (req, res) => {
  const r = adminRepos.find((x) => x.repoId === req.params.repoId) || adminRepos[0];
  const [owner, repo] = r.source.repositoryName.split("/");
  res.json({
    source: { owner, repo, branch: r.source.branch, commit: r.source.commit },
    repository: { fullName: r.source.repositoryName, private: true, archived: false, disabled: false, defaultBranch: "main", description: "Replication package", stargazers: 3, watchers: 3, forks: 0, openIssues: 1, size: 48213, language: "Python", license: "MIT", createdAt: ago(400), updatedAt: ago(2), pushedAt: ago(2), htmlUrl: "https://github.com/" + r.source.repositoryName, topics: [] },
    branchError: r.status === "error" ? "Branch not found" : undefined,
    rateLimit: { remaining: 4123, limit: 5000, reset: ahead(0.03) },
  });
});
app.delete("/api/admin/repos/:repoId", (req, res) => res.json({ status: "ready" }));
app.get("/api/admin/users", (req, res) => {
  const search = String(req.query.search || "").toLowerCase();
  const rows = adminUsers.filter((u) => !search || [u.username, u.emails[0]?.email].some((v) => String(v || "").toLowerCase().includes(search))).map((u) => {
    const { repositories, ...rest } = u;
    return Object.assign(rest, { repositories, repoCount: repositories.length });
  });
  res.json(page(req, rows, false));
});
app.get("/api/admin/users/:username/repos", (req, res) => {
  const u = adminUsers.find((x) => x.username === req.params.username || "id:" + x._id === req.params.username);
  if (!u) return res.status(404).json({ error: "user_not_found" });
  res.json(adminRepos.filter((r) => r.owner === u._id).map(repoView));
});
app.get("/api/admin/users/:username", (req, res) => {
  const u = adminUsers.find((x) => x.username === req.params.username || "id:" + x._id === req.params.username);
  if (!u) return res.status(404).json({ error: "user_not_found" });
  res.json(Object.assign({}, u, { repositories: githubRepos(u) }));
});
app.post("/api/admin/users/:username/ban", (req, res) => res.json({ ok: true, reposQueued: 2 }));
app.post("/api/admin/users/:username/:action", ok);
// Stored "Your repositories" list, as the server keeps it in MongoDB: paging
// and search read it, `force=1` simulates a GitHub refresh (about 2.5 s, then
// one new repository), and a simulated App webhook changes it in place:
//   curl -XPOST localhost:4002/__mock/repository-webhook -H 'Content-Type: application/json' \
//     -d '{"action":"added","fullName":"research/new-paper"}'      # also: removed, renamed (+ newName)
// `{"action":"reset"}` restores the fixture list, saved 3 minutes ago.
// `?repos=empty` on the first picker call starts from an empty list (first fetch).
const fixtureRepos = () => Array.from({ length: 63 }, (_, id) => ({ id, fullName: `research/project-${String(id + 1).padStart(2, "0")}`, private: id % 3 === 0 }));
const storedRepos = { rows: fixtureRepos(), syncedAt: new Date(Date.now() - 3 * 60000), syncingUntil: 0, nextId: 1000 };
const finishMockSync = () => {
  if (!storedRepos.syncingUntil || Date.now() < storedRepos.syncingUntil) return;
  storedRepos.syncingUntil = 0;
  storedRepos.syncedAt = new Date();
  if (!storedRepos.rows.some(r => r.fullName === "research/camera-ready")) storedRepos.rows.push({ id: storedRepos.nextId++, fullName: "research/camera-ready", private: true });
};
app.get("/api/user/repository_picker", (req, res) => {
  finishMockSync();
  if (req.query.repos === "empty") { storedRepos.rows = []; storedRepos.syncedAt = null; }
  if (req.query.force === "1" || (!storedRepos.rows.length && !storedRepos.syncingUntil)) {
    storedRepos.syncingUntil = Date.now() + 2500;
    if (!storedRepos.rows.length) storedRepos.rows = fixtureRepos();
  }
  const cursor = Number(req.query.cursor || 0);
  const query = String(req.query.q || "").toLowerCase();
  const matches = storedRepos.rows.filter(repo => repo.fullName.toLowerCase().includes(query))
    .sort((a, b) => a.fullName.toLowerCase().localeCompare(b.fullName.toLowerCase()));
  res.json({
    items: matches.slice(cursor, cursor + 20),
    nextCursor: cursor + 20 < matches.length ? cursor + 20 : null,
    syncedAt: storedRepos.syncedAt, syncing: !!storedRepos.syncingUntil,
    webhooks: req.query.connection !== "oauth",
  });
});
app.post("/__mock/repository-webhook", express.json(), (req, res) => {
  const { action, fullName, newName } = req.body || {};
  if (action === "reset") {
    Object.assign(storedRepos, { rows: fixtureRepos(), syncedAt: new Date(Date.now() - 3 * 60000), syncingUntil: 0 });
    return res.json({ count: storedRepos.rows.length });
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName || "")) return res.status(400).json({ error: "fullName owner/name required" });
  const existing = storedRepos.rows.find(r => r.fullName === fullName);
  if (action === "added" && !existing) storedRepos.rows.push({ id: storedRepos.nextId++, fullName, private: true });
  else if (action === "removed") storedRepos.rows = storedRepos.rows.filter(r => r.fullName !== fullName);
  else if (action === "renamed" && existing && /^[^/\s]+\/[^/\s]+$/.test(newName || "")) existing.fullName = newName;
  res.json({ count: storedRepos.rows.length });
});

app.get("/api/user/:username/all_repositories", (req, res) => {
  const u = adminUsers.find((x) => x.username === req.params.username) || adminUsers[0];
  res.json(githubRepos(u));
});
app.get("/api/admin/tokens", (req, res) => res.json(adminTokens));
app.post("/api/admin/tokens", (req, res) => res.json({ id: oid(799), name: "new token", createdAt: new Date().toISOString(), token: "agh_mock_0123456789abcdef0123456789abcdef" }));
app.delete("/api/admin/tokens/:id", (req, res) => res.json({ removed: 1 }));
app.get("/api/admin/conferences", (req, res) => res.json(page(req, adminConferences, false)));
app.delete("/api/admin/conferences/:id", ok);
app.get("/api/admin/queues/metrics", (req, res) => {
  const queue = String(req.query.queue || "download");
  const range = String(req.query.range || "1h");
  res.json({ queue, range, points: metricsPoints(queue, range) });
});
app.get("/api/admin/queues", (req, res) => {
  const selected = QUEUES.some((q) => q.key === req.query.queue) ? req.query.queue : "download";
  const search = String(req.query.search || "").toLowerCase();
  const jobs = queueJobs[selected].filter((j) => !search || j.id.toLowerCase().includes(search) || j.name.toLowerCase().includes(search));
  res.json({ queues: QUEUES, selectedQueue: selected, jobs });
});
app.post("/api/admin/queues/pause-all", ok);
app.post("/api/admin/queue/:name/retry-failed", (req, res) => res.json({ retried: 2, total: 2 }));
app.post("/api/admin/queue/:name/:action", ok);
app.delete("/api/admin/queue/:name/:id", ok);
// Illustrative email history. Cookies independently simulate empty/error states.
const emailHistory = Array.from({ length: 64 }, (_, index) => {
  const state = ["accepted", "rejected", "unknown", "sending"][index % 4];
  return { _id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    kind: index % 2 ? "owner-access" : "repository-expiration",
    recipient: index ? `author${index}@example.com` : "research-team-with-a-long-address@example.com",
    ownerId: oid(100 + index), resourceKind: "repository", resourceId: oid(800 + index),
    createdAt: ago(index / 24), completedAt: state === "sending" ? null : ago(index / 24), state,
    httpStatus: state === "accepted" ? 200 : state === "rejected" ? 429 : null };
});
function emailPeriod(query) {
  const period = query.period === undefined ? "all" : query.period;
  if (typeof period !== "string" || !["7d", "30d", "90d", "all"].includes(period)) throw Error("Invalid period");
  const chartDays = period === "all" ? 30 : parseInt(period, 10), now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - chartDays + 1));
  return { period, chartDays, start };
}
function emailFilteredRows(req, summary = false) {
  const period = emailPeriod(req.query);
  const search = req.query.search;
  if (search !== undefined && (typeof search !== "string" || search.length > 200)) throw Error("Invalid search");
  if (req.query.kind && !["repository-expiration", "owner-access"].includes(req.query.kind)) throw Error("Invalid type");
  if (!summary && req.query.state && !["accepted", "rejected", "unknown", "sending"].includes(req.query.state)) throw Error("Invalid status");
  const needle = (search || "").trim();
  let rows = /mock_emails_empty=1/.test(req.headers.cookie || "") ? [] : emailHistory;
  rows = rows.filter(row => (summary || !req.query.state || row.state === req.query.state)
    && (!req.query.kind || row.kind === req.query.kind)
    && (period.period === "all" || row.createdAt >= period.start.toISOString())
    && (!needle || row.recipient.toLowerCase().includes(needle.toLowerCase()) || [row._id, row.ownerId, row.resourceId].includes(needle)));
  if (!summary && req.query.before) {
    if (typeof req.query.before !== "string" || req.query.before.length > 200) throw Error("Invalid cursor");
    const [date, id, extra] = req.query.before.split("|");
    if (extra || !id || !/^[0-9a-f-]{36}$/.test(id) || !Number.isFinite(new Date(date).getTime())) throw Error("Invalid cursor");
    const timestamp = new Date(date).toISOString();
    rows = rows.filter(row => row.createdAt < timestamp || (row.createdAt === timestamp && row._id < id));
  }
  return { rows, ...period };
}
app.get("/api/admin/emails/summary", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (/mock_emails_error=1/.test(req.headers.cookie || "")) return res.status(503).json({ error: "Simulated history outage" });
  try {
    const { rows, period, chartDays, start } = emailFilteredRows(req, true);
    const empty = () => ({ accepted: 0, rejected: 0, unknown: 0, sending: 0 });
    const counts = empty();
    const series = Array.from({ length: chartDays }, (_, index) => ({ date: new Date(start.getTime() + index * 86400000).toISOString().slice(0, 10), ...empty() }));
    for (const row of rows) {
      counts[row.state]++;
      const day = series.find(point => point.date === row.createdAt.slice(0, 10));
      if (day) day[row.state]++;
    }
    res.json({ counts, total: rows.length, series, chartDays, period });
  } catch { res.status(400).json({ error: "Invalid email history filters." }); }
});
app.get("/api/admin/emails", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (/mock_emails_error=1/.test(req.headers.cookie || "")) return res.status(503).json({ error: "Simulated history outage" });
  try {
    const { rows } = emailFilteredRows(req);
    const entries = rows.slice(0, 50), last = entries.at(-1);
    res.json({ entries, nextCursor: rows.length > 50 ? `${last.createdAt}|${last._id}` : null });
  } catch { res.status(400).json({ error: "Invalid email history filters." }); }
});
app.use("/api/admin/errors", async (req, res, next) => {
  const scenario = errorScenario(req);
  if (scenario === "loading") await new Promise((resolve) => global.setTimeout(resolve, 20000));
  if (scenario === "offline") return res.status(503).json({ error: "Simulated outage" });
  next();
});
app.get("/api/admin/errors/issues", (req, res) => {
  const names = { repos: {}, users: {} };
  for (const u of adminUsers) names.users[u._id] = u.username;
  for (const r of adminRepos) names.repos[r.repoId] = { ownerId: r.owner, owner: names.users[r.owner], source: r.source.repositoryName, status: r.status };
  res.json(errorFixtures.issuesResponse(errorFixture, req.query, { scenario: errorScenario(req), names, states: issueStates }));
});
app.put("/api/admin/errors/issues/:fingerprint/state", express.json(), (req, res) => { const [status, body] = errorFixtures.setIssueStates(issueStates, req.body, req.params.fingerprint); res.status(status).json(body); });
app.post("/api/admin/errors/issues/state", express.json(), (req, res) => { const [status, body] = errorFixtures.setIssueStates(issueStates, req.body); res.status(status).json(body); });
// ---- Logs: a LogsQL subset over synthetic records (scripts/fixtures/logs.js). Cookie mock_errors=nologs|offline for the unavailable states.
app.get("/api/admin/logs/:kind", (req, res, next) => {
  if (!["query", "hits", "facets"].includes(req.params.kind)) return next();
  const answer = logsFixtures.logsAnswer(req.params.kind, req.query, logRows(), { scenario: errorScenario(req) });
  res.setHeader("Cache-Control", "no-store");
  return answer ? res.json(answer) : res.status(400).json({ error: "invalid_request" });
});
app.get("/api/admin/errors/correlation", (req, res) => res.json(errorFixtures.correlationResponse(errorFixture, req.query)));
app.get("/api/admin/errors/investigation", (req, res) => res.json({ state: "ready", window: req.query.window || "1h", groups: [], telemetry: { missing: [], streamers: 4, queues: 3, partial: false,
  instances: [{ service: "api", instance: "synthetic-api", last: new Date().toISOString(), dropped: 0 }, { service: "streamer", instance: "synthetic-streamer-1", last: new Date().toISOString(), dropped: 2 }], collector: { state: "reachable", dropped: 0 } } }));
app.get("/api/admin/errors", (req, res) => {
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 250));
  res.json({ entries: errorEntries.slice(offset, offset + limit), offset, limit, total: errorEntries.length, max: 5000, available: true });
});
app.get("/api/admin/errors/stats", (req, res) => res.json(errorStats));
app.delete("/api/admin/errors", (req, res) => res.json({ ok: true, cleared: errorEntries.length, hourlyCleared: 48 }));

// ---- Admin billing (/api/admin/billing/*) --------------------------------
// Grants as stored in Mongo (BillingGrant), summarized the way
// src/core/billing/report.ts does: a paper pack's three grants are one sale,
// the list shows one row per sale, revenue is the Stripe list price per
// currency (minor units), and an unknown price leaves its sales out of revenue.
// Cookies: mock_billing_empty=1 (no sales), mock_billing_norevenue=1 (Stripe
// not configured), mock_billing_slow=1 (summary never answers: loading state).
const BILLING_PLANS = [
  ["author_monthly", "Author monthly", "subscription"], ["author_annual", "Author annual", "subscription"],
  ["author_pass", "Live updates", "repository"], ["repo_extend", "Extended expiration", "repository"], ["repo_never", "Never expire", "repository"],
  ["repo_slot", "Extra repository", "repository"], ["repo_pack", "Paper pack", "repository"],
  ["conference_workshop", "Workshop", "conference"], ["conference", "Conference", "conference"], ["conference_large", "Large conference", "conference"],
];
// Stripe prices by id. "price_retired" is unknown, like a deleted price.
const BILLING_PRICES = {
  price_author_monthly: { currency: "eur", amount: 500, interval: "month" }, price_author_annual: { currency: "eur", amount: 4800, interval: "year" },
  price_author_pass: { currency: "eur", amount: 400 }, price_repo_extend: { currency: "eur", amount: 300 }, price_repo_never: { currency: "eur", amount: 1500 },
  price_repo_slot: { currency: "eur", amount: 300 }, price_repo_pack: { currency: "eur", amount: 800 },
  price_conference_workshop: { currency: "eur", amount: 9900 }, price_conference: { currency: "eur", amount: 29900 },
  price_conference_large: { currency: "usd", amount: 64900 }, // a price in another currency stays apart
};
const NEVER = "9999-12-31T00:00:00.000Z";
const PACK_PARTS = ["repo_slot", "author_pass", "repo_extend"];
const billingGrants = (() => {
  // Deterministic pseudo-random sales over 14 months, denser recently.
  let seed = 7;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const owners = adminUsers.filter((u) => u.status === "active");
  const repos = ["anonymous_github-C72C", "icse24-artifact-7B1D", "JarSift-0A3E", "runtime-repair-experiments-very-long-identifier-2ff4", "replication-package-5E1A"];
  const out = [];
  const sale = (plan, owner, days, repo, extra = {}) => {
    const purchasedAt = ago(days);
    const base = { owner: owner._id, purchasedAt, status: "paid", revoked: false, cancelAtPeriodEnd: false, priceId: "price_" + plan };
    const id = extra.id || rand().toString(36).slice(2, 10);
    if (plan === "author_monthly" || plan === "author_annual") {
      const period = plan === "author_annual" ? 365 : 30;
      const ended = extra.ended ?? (rand() < 0.25 && days > 40);
      const until = ended ? ago(Math.max(1, days - period * 2)) : ahead(period - (days % period) || 1);
      out.push({ ...base, _id: "sub_" + id, scope: "user:" + owner._id, planId: plan, subscription: true, status: ended ? "canceled" : extra.status || (rand() < 0.06 ? "past_due" : "active"), until,
        cancelAtPeriodEnd: !ended && (extra.cancel ?? rand() < 0.18) });
    } else if (plan === "repo_pack") {
      for (const part of PACK_PARTS) out.push({ ...base, _id: "cs_" + id + ":" + part, scope: "repo:" + repo, planId: part, pack: true, ...extra.grant,
        until: part === "repo_slot" ? NEVER : ago(days - (part === "author_pass" ? 180 : 365)) });
    } else if (plan.startsWith("conference")) {
      out.push({ ...base, _id: "cs_" + id, scope: "conference:" + repo, planId: plan, until: ago(days - 160), ...extra.grant });
    } else {
      const length = { author_pass: 180, repo_extend: 365 }[plan];
      out.push({ ...base, _id: "cs_" + id, scope: "repo:" + repo, planId: plan, until: length ? ago(days - length) : NEVER, ...extra.grant });
    }
  };
  const weights = [["author_monthly", 14], ["author_annual", 6], ["author_pass", 10], ["repo_extend", 8], ["repo_never", 6], ["repo_slot", 7], ["repo_pack", 9], ["conference_workshop", 2], ["conference", 2], ["conference_large", 1]];
  const total = weights.reduce((n, [, w]) => n + w, 0);
  const pick = () => { let r = rand() * total; for (const [id, w] of weights) { if ((r -= w) < 0) return id; } return "repo_slot"; };
  for (let i = 0; i < 150; i++) {
    const days = 8 + Math.floor(Math.pow(rand(), 1.6) * 412);
    const plan = pick(), owner = owners[Math.floor(rand() * owners.length)];
    const target = plan.startsWith("conference") ? ["FSE25", "ICSE26-AE", "FSE23"][Math.floor(rand() * 3)] : repos[Math.floor(rand() * repos.length)];
    sale(plan, owner, days + rand(), target);
  }
  // The last week, shaped like production: several paper packs, subscriptions
  // with one cancelling, extra repositories whose ids are short codes, a
  // conference, a USD sale, a refund and a sale whose price is unknown.
  const [tdurieux, alice, bob, noemail, longname, dmitri] = owners;
  const week = [
    ["author_monthly", alice, 0.2, null, { cancel: false, ended: false }], ["repo_slot", bob, 0.3, "031F"], ["repo_slot", bob, 0.35, "43E2"],
    ["repo_slot", noemail, 0.4, "Concept_Drift_Under_Shift-7C1A"], ["repo_pack", longname, 0.5, "BioASQ-Cond-EDE1"],
    ["repo_pack", dmitri, 1.3, "GECO-submission-E487"], ["author_monthly", tdurieux, 1.4, null, { cancel: true, ended: false }],
    ["author_annual", bob, 1.5, null, { cancel: false, ended: false }], ["author_pass", alice, 1.6, "mmse-prediction-benchmark-2D9F"],
    ["author_annual", dmitri, 1.7, null, { cancel: false, ended: false, status: "past_due" }], ["repo_slot", noemail, 1.8, "ADD-28CC"],
    ["repo_pack", alice, 2.2, "AWR-452D"], ["conference", tdurieux, 2.4, "ICSE27"], ["repo_never", bob, 2.6, "replication-package-5E1A", { grant: { revoked: true, revocationReason: "full_refund", revokedAt: ago(1.1) } }],
    ["repo_pack", bob, 3.3, "icse24-artifact-7B1D"], ["conference_large", dmitri, 3.5, "FSE27"], ["author_monthly", noemail, 4.2, null, { cancel: false, ended: false }],
    ["repo_extend", longname, 4.4, "JarSift-0A3E", { grant: { priceId: "price_retired" } }], ["author_monthly", bob, 5.3, null, { cancel: false, ended: false }],
    ["repo_pack", tdurieux, 5.5, "anonymous_github-C72C"], ["author_annual", alice, 6.2, null, { cancel: false, ended: false }], ["repo_slot", dmitri, 6.4, "4B7A"],
  ];
  for (const [plan, owner, days, target, extra] of week) sale(plan, owner, days, target, extra);
  // Older reversals: a dispute and a refund.
  const oneOffs = out.filter((g) => g._id.startsWith("cs_") && !g.pack && !g.revoked && g.purchasedAt < ago(8));
  Object.assign(oneOffs[9], { revoked: true, revocationReason: "dispute", revokedAt: ago(40) });
  Object.assign(oneOffs[14], { revoked: true, revocationReason: "full_refund", revokedAt: ago(12) });
  return out.sort((a, b) => b.purchasedAt.localeCompare(a.purchasedAt));
})();
const billingUsable = (g, now) => !g.revoked && g.until > now && ["active", "paid", "past_due"].includes(g.status);
const billingFamily = (planId) => (BILLING_PLANS.find((p) => p[0] === planId) || [])[2] || "repository";
// Mirrors periodStart in src/core/billing/report.ts: N days are N daily buckets ending today.
const billingUnit = (period) => period === "12m" ? "week" : period === "all" ? "month" : "day";
const billingTrunc = (d, unit) => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), unit === "month" ? 1 : d.getUTCDate())); if (unit === "week") x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x; };
function billingSince(period, now = new Date()) {
  const days = { "7d": 7, "30d": 30, "90d": 90, "12m": 365 }[period];
  if (!days) return null;
  const unit = billingUnit(period), start = billingTrunc(now, unit);
  start.setUTCDate(start.getUTCDate() - (unit === "week" ? 7 * (Math.floor(days / 7) - 1) : days - 1));
  return start;
}
function billingSales(grants) {
  const sales = new Map();
  const now = new Date().toISOString();
  for (const g of grants) {
    const key = g.pack ? g._id.split(":")[0] : g._id;
    const sale = sales.get(key) || { id: key, plan: g.pack ? "repo_pack" : g.planId, priceId: g.priceId, owner: g.owner, scope: g.scope, status: g.status, subscription: !!g.subscription,
      purchasedAt: g.purchasedAt, until: g.until, revoked: false, active: false, cancel: false, parts: [] };
    sale.revoked = sale.revoked || g.revoked; sale.reason = sale.reason || g.revocationReason; sale.revokedAt = sale.revokedAt || g.revokedAt;
    sale.active = sale.active || billingUsable(g, now); sale.cancel = sale.cancel || g.cancelAtPeriodEnd;
    if (g.until > sale.until) sale.until = g.until;
    if (g.pack) sale.parts.push({ planId: g.planId, until: g.until === NEVER ? null : g.until, never: g.until === NEVER });
    sales.set(key, sale);
  }
  return [...sales.values()];
}
function billingSummary(req) {
  const cookie = req.headers.cookie || "";
  const empty = /mock_billing_empty=1/.test(cookie), revenue = !/mock_billing_norevenue=1/.test(cookie);
  const period = ["7d", "30d", "90d", "12m", "all"].includes(req.query.period) ? req.query.period : "30d";
  const now = new Date(), since = billingSince(period, now);
  const sales = empty ? [] : billingSales(billingGrants);
  const inPeriod = (date) => date && (!since || new Date(date) >= since);
  const known = (s) => !!BILLING_PRICES[s.priceId];
  const money = (list, fn = () => 1) => { if (!revenue) return {}; const m = {}; for (const s of list.filter(known)) { const { currency, amount } = BILLING_PRICES[s.priceId]; m[currency] = Math.round((m[currency] || 0) + amount * fn(s)); } return m; };
  const complete = (list) => revenue && list.every(known);
  const subs = sales.filter((s) => s.active && billingFamily(s.plan) === "subscription");
  const reversals = sales.filter((s) => s.revoked && inPeriod(s.revokedAt));
  const unit = billingUnit(period);
  const next = (d) => { const x = new Date(d); if (unit === "month") x.setUTCMonth(x.getUTCMonth() + 1); else x.setUTCDate(x.getUTCDate() + (unit === "week" ? 7 : 1)); return x; };
  const first = since || (sales.length ? new Date(sales.reduce((m, s) => s.purchasedAt < m ? s.purchasedAt : m, sales[0].purchasedAt)) : null);
  const series = [];
  if (first) {
    const buckets = new Map();
    for (let d = billingTrunc(first, unit); d <= now; d = next(d)) {
      const b = { date: d.toISOString(), subscription: 0, repository: 0, conference: 0, revenue: { subscription: {}, repository: {}, conference: {} }, missing: 0 };
      buckets.set(d.getTime(), b); series.push(b);
    }
    for (const s of sales) {
      if (!inPeriod(s.purchasedAt)) continue;
      const b = buckets.get(billingTrunc(new Date(s.purchasedAt), unit).getTime());
      if (!b) continue;
      const family = billingFamily(s.plan);
      b[family]++;
      if (!revenue) continue;
      const price = BILLING_PRICES[s.priceId];
      if (price) b.revenue[family][price.currency] = (b.revenue[family][price.currency] || 0) + price.amount;
      else b.missing++;
    }
  }
  const periodSales = sales.filter((s) => inPeriod(s.purchasedAt));
  return {
    period, since, now, bucket: unit,
    subscriptions: { active: subs.length, monthly: subs.filter((s) => s.plan === "author_monthly").length, annual: subs.filter((s) => s.plan === "author_annual").length,
      cancelling: subs.filter((s) => s.cancel).length, mrr: money(subs, (s) => s.plan === "author_annual" ? 1 / 12 : 1), complete: complete(subs) },
    sales: { count: periodSales.length, revenue: money(periodSales), complete: complete(periodSales) },
    allTime: { count: sales.length, revenue: money(sales), complete: complete(sales) },
    reversals: { refunds: reversals.filter((s) => s.reason !== "dispute").length, disputes: reversals.filter((s) => s.reason === "dispute").length },
    plans: BILLING_PLANS.map(([planId, name, family]) => {
      const of = (list) => list.filter((s) => s.plan === planId);
      return { planId, name, family, active: of(sales.filter((s) => s.active)).length, sales: of(periodSales).length, revenue: money(of(periodSales)), revenueComplete: complete(of(periodSales)),
        allTimeSales: of(sales).length, allTimeRevenue: money(of(sales)), allTimeRevenueComplete: complete(of(sales)) };
    }),
    series,
    revenue: { available: revenue, reason: revenue ? null : "stripe_not_configured", basis: "list_price",
      missingSales: revenue ? periodSales.filter((s) => !known(s)).length : 0, missingAllTimeSales: revenue ? sales.filter((s) => !known(s)).length : 0, missingSubscriptions: revenue ? subs.filter((s) => !known(s)).length : 0 },
    webhooks: empty
      ? { pending: 0, failed: 0, oldestPendingSeconds: 0, unresolved: 0, reconciliationFailed: 0, lastError: null, unreviewedRevocations: 0, latestRevocation: null }
      : { pending: 2, failed: 1, oldestPendingSeconds: 140, unresolved: 0, reconciliationFailed: 0, unreviewedRevocations: 1, latestRevocation: { reason: "full_refund", createdAt: ago(3) },
        lastError: { type: "invoice.paid", state: "failed", error: "api_error:rate_limit", attempts: 12, receivedAt: ago(0.2) } },
  };
}
app.get("/api/admin/billing/summary", (req, res) => {
  if (/mock_billing_slow=1/.test(req.headers.cookie || "")) return; // never answers
  res.json(billingSummary(req));
});
app.get("/api/admin/billing/grants", (req, res) => {
  const cookie = req.headers.cookie || "";
  const revenue = !/mock_billing_norevenue=1/.test(cookie);
  const word = (v) => typeof v === "string" && /^[a-z0-9_]{1,40}$/.test(v) ? v : "";
  const plan = word(req.query.plan), status = word(req.query.status), state = word(req.query.state), since = billingSince(word(req.query.period));
  const search = String(req.query.search || "").toLowerCase();
  const name = (s) => (adminUsers.find((u) => u._id === s.owner) || {}).username;
  const stateOf = (s) => s.revoked ? "revoked" : s.active ? "active" : "expired";
  let rows = /mock_billing_empty=1/.test(cookie) ? [] : billingSales(billingGrants);
  rows = rows.filter((s) => (!plan || s.plan === plan) && (!status || s.status === status) && (!since || new Date(s.purchasedAt) >= since) && (!search || (name(s) || "").toLowerCase().includes(search)));
  const stateCounts = { active: 0, expired: 0, revoked: 0 };
  for (const s of rows) stateCounts[stateOf(s)]++;
  if (state) rows = rows.filter((s) => stateOf(s) === state);
  const field = req.query.sort === "until" ? "until" : "purchasedAt", dir = req.query.direction === "asc" ? 1 : -1;
  rows = [...rows].sort((a, b) => dir * a[field].localeCompare(b[field]));
  const pageNo = Math.max(1, parseInt(req.query.page, 10) || 1), limit = Math.min(100, parseInt(req.query.limit, 10) || 25);
  const results = rows.slice((pageNo - 1) * limit, pageNo * limit).map((s) => {
    const [kind, id] = s.scope.split(/:(.*)/s);
    const price = revenue && BILLING_PRICES[s.priceId];
    return { id: s.id.replace(/[^a-z0-9]/gi, "").slice(-12), user: name(s) || null, planId: s.plan, pack: s.plan === "repo_pack", family: billingFamily(s.plan), subscription: s.subscription,
      parts: [...s.parts].sort((a, b) => PACK_PARTS.indexOf(a.planId) - PACK_PARTS.indexOf(b.planId)),
      status: s.status, state: stateOf(s), purchasedAt: s.purchasedAt, until: s.until === NEVER ? null : s.until, never: s.until === NEVER,
      cancelAtPeriodEnd: s.cancel, revoked: s.revoked, revocationReason: s.reason || null, revokedAt: s.revokedAt || null,
      scope: kind === "repo" || kind === "conference" ? { kind, id } : { kind: "account", id: null },
      amount: price ? { value: price.amount, currency: price.currency, interval: s.subscription ? price.interval : null, intervalCount: 1 } : null,
      amountMissing: price ? null : revenue ? "unresolved" : "stripe_not_configured" };
  });
  res.json({ page: pageNo, limit, total: rows.length, results, stateCounts, statuses: [...new Set(billingGrants.map((g) => g.status))].sort() });
});

// Reviewer pages for an anonymized pull request and gist: several files, a long
// diff, issue and review comments, and redacted terms in the title, body and diff.
const PR_ID = "robust-repair-pr-1F3A";
const longEvalBody = Array.from({ length: 46 }, (_, i) => `+    rows.append(score_task(model, tasks[${i}], seed=seed))  # task ${i + 1}`).join("\n");
const prDiff = [
  "diff --git a/src/evaluate.py b/src/evaluate.py",
  "index 3f2a1c0..8b9d4e2 100644",
  "--- a/src/evaluate.py",
  "+++ b/src/evaluate.py",
  "@@ -1,18 +1,24 @@",
  " # Evaluation harness for the XXXX-1 repair model.",
  " import argparse",
  " import json",
  "+import statistics",
  " ",
  " from utils.data import load_dataset",
  "+from utils.seeds import SEEDS",
  " ",
  " ",
  "-def evaluate(model, tasks):",
  "-    return [score_task(model, t) for t in tasks]",
  "+def evaluate(model, tasks, seeds=SEEDS):",
  "+    \"\"\"Score every task once per seed and keep the per-seed rows.\"\"\"",
  "+    rows = []",
  "+    for seed in seeds:",
  "+        rows.extend(score_task(model, t, seed=seed) for t in tasks)",
  "+    return rows",
  " ",
  " ",
  " def main():",
  "     parser = argparse.ArgumentParser(description=\"Evaluate a checkpoint\")",
  "     parser.add_argument(\"--checkpoint\", required=True)",
  "+    parser.add_argument(\"--seeds\", type=int, nargs=\"+\", default=SEEDS)",
  "     args = parser.parse_args()",
  "-    rows = evaluate(load_model(args.checkpoint), load_dataset(\"data/test.jsonl\"))",
  "+    rows = evaluate(load_model(args.checkpoint), load_dataset(\"data/test.jsonl\"), args.seeds)",
  "+    print(\"mean accuracy\", statistics.mean(r[\"accuracy\"] for r in rows))",
  "     with open(\"out/results.jsonl\", \"w\") as f:",
  "         for row in rows:",
  "             f.write(json.dumps(row) + \"\\n\")",
  "@@ -40,6 +46,58 @@ def score_task(model, task):",
  "     return {\"task\": task[\"id\"], \"accuracy\": acc}",
  " ",
  " ",
  "+def score_all(model, tasks, seed):",
  "+    rows = []",
  longEvalBody,
  "+    return rows",
  "+",
  "+",
  " if __name__ == \"__main__\":",
  "     main()",
  "diff --git a/src/utils/seeds.py b/src/utils/seeds.py",
  "new file mode 100644",
  "index 0000000..1d2c3b4",
  "--- /dev/null",
  "+++ b/src/utils/seeds.py",
  "@@ -0,0 +1,6 @@",
  "+\"\"\"Seeds used for every number in the paper (see XXXX-2 lab notes).\"\"\"",
  "+",
  "+SEEDS = [1, 2, 3, 4, 5]",
  "+",
  "+# Seed 6 diverged on the XXXX-2 cluster; keep it out of the mean.",
  "+EXCLUDED = [6]",
  "diff --git a/configs/base.yaml b/configs/base.yaml",
  "index 6a7b8c9..0d1e2f3 100644",
  "--- a/configs/base.yaml",
  "+++ b/configs/base.yaml",
  "@@ -1,5 +1,6 @@",
  "-# Base configuration (XXXX-1)",
  "+# Base configuration",
  " data: data/train.jsonl",
  " model: transformer-small",
  "-seed: 1",
  "+seeds: [1, 2, 3, 4, 5]",
  "+batch_size: 16",
  " output: /home/XXXX-3/out",
  "diff --git a/scripts/sweep.sh b/scripts/sweep.sh",
  "new file mode 100755",
  "index 0000000..aa11bb2",
  "--- /dev/null",
  "+++ b/scripts/sweep.sh",
  "@@ -0,0 +1,7 @@",
  "+#!/usr/bin/env bash",
  "+# Run the five seeds of Table 2 in sequence.",
  "+set -euo pipefail",
  "+for seed in 1 2 3 4 5; do",
  "+  python src/train.py --config configs/base.yaml --seed \"$seed\"",
  "+done",
  "+python src/evaluate.py --checkpoint out/checkpoints/last.pt",
  "diff --git a/README.md b/README.md",
  "index 1234567..89abcde 100644",
  "--- a/README.md",
  "+++ b/README.md",
  "@@ -8,9 +8,12 @@ Utilities for reproducing the paper's experiments.",
  " ## Quick start",
  " ",
  " ```bash",
  "-# maintained by XXXX-1",
  " pip install -r requirements.txt",
  " python src/train.py --config configs/base.yaml",
  "+# all five seeds, then the evaluation",
  "+bash scripts/sweep.sh",
  " ```",
  " ",
  "+Results are the mean of five seeds; see `src/utils/seeds.py`.",
  "+",
  " Contact: XXXX-3",
  "diff --git a/scripts/old_eval.sh b/scripts/old_eval.sh",
  "deleted file mode 100644",
  "index 5566778..0000000",
  "--- a/scripts/old_eval.sh",
  "+++ /dev/null",
  "@@ -1,3 +0,0 @@",
  "-#!/usr/bin/env bash",
  "-# Single-seed evaluation used before the camera-ready.",
  "-python src/evaluate.py --checkpoint out/checkpoints/last.pt",
].join("\n") + "\n";
const prContent = {
  anonymizeDate: ago(1), merged: false, state: "open", draft: false,
  title: "Average Table 2 over five seeds in the XXXX-1 evaluation harness",
  body: "This replaces the single-seed evaluation with the five-seed protocol described in Section 5 of the paper.\n\n## Changes\n\n- `evaluate()` scores every task once per seed and keeps the per-seed rows.\n- New `src/utils/seeds.py` lists the seeds; seed 6 is excluded (it diverged on the XXXX-2 cluster).\n- `scripts/sweep.sh` trains and evaluates all five seeds.\n\n## How to test\n\n```bash\nbash scripts/sweep.sh\n```\n\nThe mean accuracy should be within one point of Table 2. cc @XXXX-3",
  author: "XXXX-3", baseRef: "main", headRef: "XXXX-3/five-seeds",
  diff: prDiff,
  creationDate: ago(9), updatedDate: ago(2),
  commits: [
    { message: "Score every task once per seed", author: "XXXX-3", date: ago(9) },
    { message: "Add the seed list and exclude seed 6\n\nSeed 6 diverged on the XXXX-2 cluster.", author: "XXXX-3", date: ago(8) },
    { message: "Add scripts/sweep.sh for the five-seed protocol", author: "XXXX-3", date: ago(6) },
    { message: "Drop the single-seed evaluation script", author: "XXXX-3", date: ago(5) },
    { message: "Document the sweep in the README", author: "XXXX-4", date: ago(3) },
  ],
  comments: [
    { author: "XXXX-4", body: "Thanks! I ran the sweep on a second machine and got 78.7 mean accuracy, which matches Table 2 within 0.2.", creationDate: ago(7), updatedDate: ago(7) },
    { author: "XXXX-3", body: "Great, I also added `scripts/sweep.sh` so reviewers can run the same protocol. The README points to it now.", creationDate: ago(4), updatedDate: ago(4) },
  ],
  reviewComments: [
    { path: "src/evaluate.py", line: 15, comments: [
      { author: "XXXX-4", body: "Should the default come from the config instead of `SEEDS`? Otherwise `configs/base.yaml` and this list can drift.", creationDate: ago(6), updatedDate: ago(6) },
      { author: "XXXX-3", body: "Good point. The config now has `seeds:` and the CLI flag overrides it; `SEEDS` is only the fallback.", creationDate: ago(5), updatedDate: ago(5) },
    ] },
    { path: "src/utils/seeds.py", line: 5, comments: [
      { author: "XXXX-4", body: "Can we say why seed 6 diverged? A reviewer will ask.", creationDate: ago(6), updatedDate: ago(6) },
    ] },
  ],
};
app.get(`/api/pr/${PR_ID}/options`, (req, res) => res.json({ url: null, lastUpdateDate: ago(1), isAdmin: false, isOwner: false }));
app.get(`/api/pr/${PR_ID}/content`, (req, res) => res.json(prContent));

const GIST_ID = "robust-repair-gist-8D2E";
const gistContent = {
  anonymizeDate: ago(2), isPublic: false,
  description: "Five-seed evaluation notes for the XXXX-1 replication",
  ownerLogin: "XXXX-3", creationDate: ago(20), updatedDate: ago(3),
  files: [
    { filename: "PROTOCOL.md", language: "Markdown", type: "text/markdown", size: 1480, content: "# Evaluation protocol\n\nHow the numbers in Table 2 were produced, written for the artifact reviewers.\n\n## Setup\n\nOne GPU with 16 GB of memory. Install the pinned packages from `requirements.lock`.\n\n### Data\n\nThe three benchmarks are mirrored on Zenodo; `fetch.sh` downloads and checks them.\n\n## Running the sweep\n\nRun `sweep.sh` below. It trains five seeds in sequence and then evaluates the last checkpoint of each.\n\n### Seeds\n\nSeeds 1 to 5. Seed 6 diverged on the XXXX-2 cluster and is excluded.\n\n## Results from XXXX-2\n\nMean accuracy 78.9 over the five seeds, standard deviation 0.3.\n\n## Contact\n\nQuestions go through the conference system, not to XXXX-1 directly.\n" },
    { filename: "sweep.sh", language: "Shell", type: "application/x-sh", size: 240, content: "#!/usr/bin/env bash\n# Run the five seeds of Table 2 in sequence.\nset -euo pipefail\nfor seed in 1 2 3 4 5; do\n  python src/train.py --config configs/base.yaml --seed \"$seed\"\ndone\npython src/evaluate.py --checkpoint out/checkpoints/last.pt\n" },
    { filename: "aggregate.py", language: "Python", type: "application/x-python", size: 980, content: "\"\"\"Aggregate per-seed rows into Table 2 (XXXX-1, 2026).\"\"\"\nimport json\nimport statistics\nimport sys\n\n\ndef load(path):\n    with open(path) as f:\n        return [json.loads(line) for line in f if line.strip()]\n\n\ndef table(rows):\n    by_bench = {}\n    for row in rows:\n        by_bench.setdefault(row[\"benchmark\"], []).append(row[\"accuracy\"])\n    return {name: (statistics.mean(v), statistics.pstdev(v)) for name, v in sorted(by_bench.items())}\n\n\nif __name__ == \"__main__\":\n    for name, (mean, sd) in table(load(sys.argv[1])).items():\n        print(f\"{name:12} {mean:5.1f} ± {sd:.1f}\")\n" },
    { filename: "results.json", language: "JSON", type: "application/json", size: 310, content: "{\n  \"Defects4J\": { \"mean\": 78.9, \"sd\": 0.3 },\n  \"QuixBugs\": { \"mean\": 82.5, \"sd\": 1.1 },\n  \"Bears\": { \"mean\": 61.2, \"sd\": 0.8 }\n}\n" },
  ],
  comments: [
    { author: "XXXX-4", body: "Ran `sweep.sh` on a second machine: Defects4J 78.7, within the reported deviation.", creationDate: ago(4), updatedDate: ago(4) },
  ],
};
app.get(`/api/gist/${GIST_ID}/options`, (req, res) => res.json({ url: null, lastUpdateDate: ago(2), isAdmin: false, isOwner: false }));
app.get(`/api/gist/${GIST_ID}/content`, (req, res) => res.json(gistContent));


// A gist with every format the explorer renders, for the per-file viewers and the
// Rendered/Raw toggle. Binary files are base64, as the gist content route returns them.
const FORMATS_GIST_ID = "replication-gist-formats-5B71";
const b64 = (buf) => Buffer.from(buf).toString("base64");
const toneWav = (() => {
  const rate = 8000, n = rate; // one second, 440 Hz
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8); head.write("fmt ", 12);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
})();
const galleryBytes = (name) => fs.readFileSync(path.join(GALLERY_DIR, name));
const formatsGist = {
  anonymizeDate: ago(2), isPublic: true, description: "Replication files for the XXXX-1 artifact, one of each format",
  ownerLogin: "XXXX-3", creationDate: ago(12), updatedDate: ago(2),
  files: [
    { filename: "README.md", language: "Markdown", type: "text/markdown", size: 320, content: "# Replication files\n\nOne file of each kind the reviewer page renders, prepared by XXXX-1.\n\n## Contents\n\n- `results.csv`: the per-seed table\n- `analysis.ipynb`: the notebook behind Figure 1\n\n## Results\n\n| Model | Accuracy | Plausible |\n| --- | ---: | ---: |\n| Baseline | 71.2 | 412 |\n| + Aug. | 74.0 | 447 |\n| + Pretrain | 76.1 | 471 |\n| Ours | 78.9 | 503 |\n\n## Contact\n\nThrough the conference system.\n" },
    { filename: "results.csv", language: "CSV", type: "text/csv", size: galleryText["results.csv"].length, content: galleryText["results.csv"].replace("Baseline,1", "XXXX-2 baseline,1") },
    { filename: "analysis.ipynb", language: "Jupyter Notebook", type: "application/x-ipynb+json", size: galleryNotebook.length, content: galleryNotebook },
    { filename: "train.py", language: "Python", type: "application/x-python", size: 160, content: "# Copyright 2026 XXXX-1\nimport argparse\n\n\ndef main():\n    parser = argparse.ArgumentParser()\n    parser.add_argument(\"--seed\", type=int, default=1)\n    print(parser.parse_args())\n" },
    { filename: "pipeline.svg", language: "SVG", type: "image/svg+xml", size: galleryText["figures/pipeline.svg"].length, content: galleryText["figures/pipeline.svg"] },
    { filename: "accuracy.png", type: "image/png", size: galleryPng.length, encoding: "base64", content: b64(galleryPng) },
    { filename: "paper.pdf", type: "application/pdf", size: galleryBytes("paper.pdf").length, encoding: "base64", content: b64(galleryBytes("paper.pdf")) },
    { filename: "demo.mp4", type: "video/mp4", size: galleryBytes("demo/demo.mp4").length, encoding: "base64", content: b64(galleryBytes("demo/demo.mp4")) },
    { filename: "tone.wav", type: "audio/wav", size: toneWav.length, encoding: "base64", content: b64(toneWav) },
    { filename: "checkpoint.bin", type: "application/octet-stream", size: galleryCheckpoint.length, encoding: "base64", content: b64(galleryCheckpoint) },
    { filename: "train.parquet", type: "application/octet-stream", size: 312 * 1024 * 1024, encoding: "base64", tooLarge: true },
  ],
  comments: [],
};
app.get(`/api/gist/${FORMATS_GIST_ID}/options`, (req, res) => res.json({ url: null, lastUpdateDate: ago(2), isAdmin: false, isOwner: false }));
app.get(`/api/gist/${FORMATS_GIST_ID}/content`, (req, res) => res.json(formatsGist));

app.all("/api/{*rest}", (req, res) => res.status(404).json({ error: "not mocked: " + req.path }));

app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  next();
});
const indexing = require("../src/server/search-indexing");
app.use(indexing.searchIndexing);
app.get("/robots.txt", (req, res) => res.type("text/plain").send(indexing.robotsTxt("anonymous.4open.science")));
app.get("/sitemap.xml", (req, res) => res.type("application/xml").send(indexing.sitemapXml("anonymous.4open.science")));
// index: false so "/" falls through to the placeholder-filled index.html below.
app.use(express.static(PUBLIC_DIR, { etag: false, cacheControl: false, index: false }));
// Like src/server/index.ts: a README's relative image (/r/<id>/figures/x.png,
// requested without text/html) redirects to the file endpoint.
app.get("/r/:repoId/{*rest}", (req, res, next) => {
  if ((req.headers.accept || "").includes("text/html")) return next();
  res.redirect(`/api/repo/${req.params.repoId}/file/${req.params.rest.join("/")}`);
});
app.get("/{*rest}", (req, res) => {
  const rendered = process.env.ANON && { "/": "home", "/faq": "faq" }[req.path];
  const content = rendered ? fs.readFileSync(path.join(PUBLIC_DIR, "rendered", `${rendered}.html`), "utf-8") : "";
  if (!indexing.isAppPath(req.path) && !req.path.startsWith("/github/")) res.status(404);
  res.type("html").send(indexing.renderPage(indexHtml(), req.path, "anonymous.4open.science", content));
});

app.listen(PORT, () => {
  console.log(`mock ui  http://localhost:${PORT}/dashboard`);
});
