// Reviewer pages for an anonymized gist (/gist/:id) and pull request (/pr/:id):
// outlines, scroll spy, the parsed diff and the conversation timeline.
import { nextTick } from "vue";
import { activeSection, jumpTo, redactParts } from "./outline.js";
import { parseDiff, hangIndent } from "./formatters.js";
import { createListeners } from "./state.js";

export const lineCount = (text) => (text ? String(text).replace(/\n$/, "").split("\n").length : 0);
export const isMarkdownFile = (file) => /\.(md|markdown|mdx)$/i.test(file?.filename || "") || file?.language === "Markdown";

// Shared by both pages: slots, the narrow-screen menu and the scroll spy.
function setupOutline(state, anchors) {
  const listen = createListeners();
  state.redactParts = redactParts;
  state.hangIndent = hangIndent;
  state.tocOpen = false;
  state.activeAnchor = "";
  const update = () => {
    const ids = anchors();
    if (!ids.length) return;
    const current = activeSection(ids, { offset: 64, scroller: window.document.querySelector("main.app-view") });
    if (state.activeAnchor !== current) state.activeAnchor = current;
  };
  // Capture: the page may scroll inside the app's main element rather than the window.
  listen(window, "scroll", update, { capture: true, passive: true });
  listen(window, "resize", update, { passive: true });
  listen(window.document, "click", (e) => { if (state.tocOpen && !e.target.closest?.(".toc-menu")) state.tocOpen = false; });
  listen(window.document, "keydown", (e) => { if (e.key === "Escape" && state.tocOpen) state.tocOpen = false; });
  state.jumpToAnchor = (id) => {
    state.tocOpen = false;
    if (jumpTo(id)) state.activeAnchor = id;
  };
  return update;
}

export function setupGistPage(state) {
  state.fileOutlines = {};
  state.gistFileId = (index) => "file-" + (index + 1);
  state.setFileOutline = (index, list) => {
    const prev = state.fileOutlines[index];
    if (prev && prev.map((h) => h.id).join() === list.map((h) => h.id).join()) return;
    state.fileOutlines = { ...state.fileOutlines, [index]: list };
  };
  // Each file (name, language, lines), with a Markdown file's headings nested under it.
  state.gistToc = () => (state.details?.files || []).map((file, index) => ({
    id: state.gistFileId(index),
    index,
    parts: redactParts(file.filename),
    language: isMarkdownFile(file) ? "Markdown" : file.language || "Text",
    lines: lineCount(file.content),
    headings: isMarkdownFile(file) ? state.fileOutlines[index] || [] : [],
  }));
  const anchors = () => state.gistToc().flatMap((f) => [f.id, ...f.headings.map((h) => h.id)]);
  // Worth an outline from two files, or one Markdown file with three headings.
  state.showGistToc = () => {
    const toc = state.gistToc();
    return state.tabState?.active === "files" && (toc.length >= 2 || (toc[0]?.headings.length || 0) >= 3);
  };
  state.activeFileIndex = () => {
    const toc = state.gistToc();
    const hit = toc.find((f) => f.id === state.activeAnchor || f.headings.some((h) => h.id === state.activeAnchor));
    return hit ? hit.index : 0;
  };
  setupOutline(state, anchors);
}

const stateOf = (d) => d?.merged ? "merged" : d?.draft && d?.state === "open" ? "draft" : d?.state === "closed" ? "closed" : "open";

export function setupPullRequestPage(state) {
  let diffCache = { diff: null, threads: null, files: [] };
  // Files of the diff; review threads hang under the line they were left on, or
  // at the end of the file when that line is not in the diff.
  state.prFiles = () => {
    const diff = state.details?.diff, threads = state.details?.reviewComments || [];
    if (diffCache.diff === diff && diffCache.threads === threads) return diffCache.files;
    const files = parseDiff(diff).map((file, index) => {
      const own = threads.filter((t) => t.path === file.path);
      const placed = new Set();
      const lines = file.lines.map((line) => {
        const at = own.filter((t) => !placed.has(t) && t.line != null && t.line === (line.newNo || line.oldNo));
        at.forEach((t) => placed.add(t));
        return at.length ? { ...line, threads: at } : line;
      });
      return { ...file, index, id: "diff-" + (index + 1), lines, parts: redactParts(file.path),
        dir: file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : "",
        name: file.path.slice(file.path.lastIndexOf("/") + 1),
        threads: own.length, looseThreads: own.filter((t) => !placed.has(t)) };
    });
    diffCache = { diff, threads, files };
    return files;
  };
  state.prStats = () => state.prFiles().reduce((s, f) => ({ files: s.files + 1, additions: s.additions + f.additions, deletions: s.deletions + f.deletions }), { files: 0, additions: 0, deletions: 0 });
  // GitHub's five-square bar: green for additions, red for deletions.
  state.diffBar = (file) => {
    const total = file.additions + file.deletions;
    const add = total ? Math.round((file.additions / total) * 5) : 0;
    const del = total ? Math.min(5 - add, Math.round((file.deletions / total) * 5)) : 0;
    return [...Array(add).fill("add"), ...Array(del).fill("del"), ...Array(5 - add - del).fill("none")];
  };
  state.prState = () => stateOf(state.details);
  state.prStateLabel = () => ({ merged: "Merged", draft: "Draft", closed: "Closed", open: "Open" })[state.prState()];
  state.collapsedFiles = {};
  state.toggleFile = (index) => { state.collapsedFiles = { ...state.collapsedFiles, [index]: !state.collapsedFiles[index] }; };
  state.allCollapsed = () => state.prFiles().length > 0 && state.prFiles().every((f) => state.collapsedFiles[f.index]);
  state.toggleAllFiles = () => {
    const collapse = !state.allCollapsed();
    state.collapsedFiles = Object.fromEntries(state.prFiles().map((f) => [f.index, collapse]));
  };
  state.reviewThreadCount = () => (state.details?.reviewComments || []).length;
  state.conversationCount = () => (state.details?.comments?.length || 0) + state.reviewThreadCount();
  // Comments and review threads in date order (undated items keep their order).
  state.prTimeline = () => {
    const items = [
      ...(state.details?.comments || []).map((c, i) => ({ key: "c" + i, kind: "comment", date: c.creationDate || c.updatedDate, comments: [c] })),
      ...(state.details?.reviewComments || []).map((t, i) => ({ key: "r" + i, kind: "review", date: t.comments?.[0]?.creationDate, thread: t, comments: t.comments || [],
        file: state.prFiles().find((f) => f.path === t.path) })),
    ];
    if (items.every((i) => i.date)) items.sort((a, b) => new Date(a.date) - new Date(b.date));
    return items;
  };
  // Commits grouped by day like GitHub; no SHAs (they identify the repository).
  state.commitGroups = () => {
    const groups = [];
    (state.details?.commits || []).forEach((commit, index) => {
      const [headline, ...rest] = String(commit.message || "").split("\n");
      const day = commit.date ? state.fmt?.date(commit.date) : "";
      let group = groups[groups.length - 1];
      if (!group || group.day !== day) groups.push((group = { day, commits: [] }));
      group.commits.push({ ...commit, index: index + 1, headline, detail: rest.join("\n").trim() });
    });
    return groups;
  };
  state.showFileToc = () => state.tabState?.active === "files" && state.prFiles().length >= 2;
  state.activeFileIndex = () => {
    const hit = state.prFiles().find((f) => f.id === state.activeAnchor);
    return hit ? hit.index : 0;
  };
  state.openTab = (tab) => { state.tabState = { active: tab }; state.tocOpen = false; };
  // A review thread's "View in diff": switch tab, expand the file, scroll to it.
  state.showInDiff = (file) => {
    if (!file) return;
    state.openTab("files");
    state.collapsedFiles = { ...state.collapsedFiles, [file.index]: false };
    nextTick(() => state.jumpToAnchor(file.id));
  };
  state.jumpToFile = (file) => {
    state.collapsedFiles = { ...state.collapsedFiles, [file.index]: false };
    state.jumpToAnchor(file.id);
  };
  setupOutline(state, () => (state.tabState?.active === "files" ? state.prFiles().map((f) => f.id) : []));
}

// The tab a pull request opens on: its conversation when there is one.
export function defaultPullRequestTab(details) {
  if (details?.body || details?.comments?.length || details?.reviewComments?.length) return "conversation";
  if (details?.diff) return "files";
  return details?.commits?.length ? "commits" : "conversation";
}
