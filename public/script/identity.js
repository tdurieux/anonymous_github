// Finds the words in a repository that give its authors away: names, emails,
// usernames and institutions. Pure functions, shared by the landing page demo
// and the "Terms to redact" suggestions of the anonymize form. A suggestion is
// only ever something that appears in the given texts.
// A dot belongs to an initial ("J. Smith"); after a word it ends the sentence.
const NAME_WORD = "\\p{Lu}(?:\\.(?:-?\\p{Lu}\\.){0,3}|[\\p{L}'’-]*)";
const NAME = `${NAME_WORD}(?:[ \\t]+(?:(?:de|da|del|van|von|der|den|la|le|bin|al)[ \\t]+)*${NAME_WORD}){1,3}`;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,24}/g;
const URL_RE = /\bhttps?:\/\/[^\s<>()[\]"'`]+[^\s<>()[\]"'`.,;:!?]/g;
const PLACE = "University|Institute|College|Laboratory|Laboratories|Labs?";
const NOT_A_NAME = /^(?:the|a|an|all|free software foundation|contributors?|authors?|apache software foundation|your name|name of|copyright|license|mit license|table of|read the)\b|\b(?:authors?|name|contributors)\b|james hacker|ty coon/i;

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const letters = "\\p{L}\\p{N}_";
const plain = text => text.normalize("NFD").replace(/\p{Diacritic}/gu, "");
const bounded = term => {
  const chars = [...term];
  const word = new RegExp(`[${letters}]`, "u");
  return (word.test(chars[0]) ? `(?<![${letters}])` : "") + escape(term) + (word.test(chars.at(-1)) ? `(?![${letters}])` : "");
};

// "owner/repository", or any github.com URL that points into a repository.
export function parseRepository(input) {
  const text = String(input || "").trim().replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/[?#].*$/, "");
  const match = /^([A-Za-z\d](?:[A-Za-z\d-]{0,38}))\/([\w.-]{1,100})(?:\/|$)/.exec(text);
  if (!match) return null;
  const repo = match[2].replace(/\.git$/i, "");
  return repo && !/^\.+$/.test(repo) ? { owner: match[1], repo } : null;
}

// Splits text into plain and redacted parts. Like the anonymizer, a term
// inside a URL redacts the whole URL, and matching ignores case and word parts.
export function redactParts(text, terms) {
  const active = terms.filter(term => term.text).sort((a, b) => b.text.length - a.text.length);
  if (!text || !active.length) return text ? [{ text }] : [];
  const find = active.map(term => ({ n: term.n, re: new RegExp(bounded(term.text), "giu") }));
  const taken = [];
  const free = (start, end) => taken.every(hit => end <= hit.start || start >= hit.end);
  for (const url of text.matchAll(URL_RE)) {
    const hit = find.find(term => { term.re.lastIndex = 0; const inside = term.re.test(url[0]); term.re.lastIndex = 0; return inside; });
    if (hit) taken.push({ start: url.index, end: url.index + url[0].length, n: hit.n });
  }
  for (const term of find) for (const match of text.matchAll(term.re)) {
    if (match[0] && free(match.index, match.index + match[0].length)) taken.push({ start: match.index, end: match.index + match[0].length, n: term.n });
  }
  taken.sort((a, b) => a.start - b.start);
  const parts = [];
  let at = 0;
  for (const hit of taken) {
    if (hit.start > at) parts.push({ text: text.slice(at, hit.start) });
    parts.push({ text: text.slice(hit.start, hit.end), n: hit.n });
    at = hit.end;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

const clean = value => String(value || "").replace(/[*_`{}[\]"]+/g, " ").replace(/\s+/g, " ").replace(/^[\s,;:.-]+|[\s,;:-]+$/g, "").replace(/(?<=\p{Ll}{2})\.$/u, "").trim();
const looksLikeName = value => value.length >= 4 && value.length <= 48 && !NOT_A_NAME.test(value) && !/\d|https?:|[<>()/|]/.test(value) && value.split(" ").length <= 5;

// `people` are public commit authors ({ name, login }), `profile` the owner's
// public profile. Neither is suggested unless the texts mention it.
export function findIdentities({ owner = "", texts = [], people = [], profile = {} }) {
  const text = texts.filter(Boolean).map(part => String(part).slice(0, 60000)).join("\n").slice(0, 200000);
  const found = new Map();
  const add = (kind, raw) => {
    const value = clean(raw);
    const key = plain(value).toLowerCase();
    if (value.length < 3 || found.has(key)) return;
    const count = [...text.matchAll(new RegExp(bounded(value), "giu"))].length;
    if (count) found.set(key, { text: value, kind, count });
  };
  const all = (re, kind, group = 1) => { for (const match of text.matchAll(re)) if (kind !== "Name" || looksLikeName(clean(match[group]))) add(kind, match[group]); };

  for (const [mail] of text.matchAll(EMAIL)) if (!/^(?:git|noreply|no-reply)@|@(?:users\.noreply\.github\.com|example\.(?:com|org|net))$/i.test(mail)) add("Email", mail);
  if (looksLikeName(clean(profile.name))) add("Name", profile.name);
  for (const person of people) {
    if (/\[bot\]|\bbot$|^github|^dependabot/i.test(`${person.name || ""}`)) continue;
    if (looksLikeName(clean(person.name))) add("Name", person.name);
  }
  // Files that state their authors.
  for (const [, list] of text.matchAll(/\bauthors?\s*=\s*(?:\{|")([^}"]{3,400})(?:\}|")/gi)) {
    for (const name of list.split(/\s+and\s+|\s*;\s*/)) if (looksLikeName(clean(name))) add("Name", name);
  }
  all(/^[ \t]*(?:-[ \t]*)?(?:family-names|given-names):[ \t]*["']?([^"'\n]+)/gim, "Name");
  all(/"author"\s*:\s*(?:\{[^}]*?"name"\s*:\s*)?"([^"<(]+)/gi, "Name");
  all(/\bname\s*=\s*"([^"]+)"\s*,\s*email\s*=/gi, "Name");
  all(new RegExp(`(?:©|\\(c\\)|copyright)[ \\t]*(?:(?:\\(c\\)|©|\\d{4}(?:[ \\t]*[-–,][ \\t]*(?:\\d{4}|present))*)[ \\t,]*){1,4}(?:by[ \\t]+)?(${NAME})`, "giu"), "Name");
  all(new RegExp(`(?:[Aa]uthors?:|(?:[Dd]eveloped|[Cc]reated|[Ww]ritten|[Mm]aintained|[Mm]ade|[Bb]uilt|[Cc]ontributed|[Pp]roposed) by)[ \\t]*[*_[]*(${NAME})`, "gu"), "Name");
  // "by Jane Smith (MIT CSAIL)", "by Jane Smith and Ravi Kumar at MIT CSAIL", "write to Jane Smith".
  const pair = `${NAME}(?:(?:,|,? and|,? &)[ \\t]+${NAME}){0,5}`, place = `(?:${NAME_WORD}[ \\t]+){0,4}${NAME_WORD}`;
  for (const [, list, inside, at] of text.matchAll(new RegExp(`\\bby[ \\t]+(${pair})[ \\t]*(?:\\((${place})\\)|(?:at|from)[ \\t]+(?:the[ \\t]+)?(${place}))`, "gu"))) {
    for (const name of list.split(/,? and |,? & |, /)) if (looksLikeName(clean(name))) add("Name", name);
    add("Affiliation", inside || at);
  }
  all(new RegExp(`\\b(?:[Ww]rite to|[Cc]ontact|[Ee]mail)[ \\t]+(${NAME})`, "gu"), "Name");
  // Institutions.
  if (profile.company) add("Affiliation", String(profile.company).replace(/^@/, ""));
  all(new RegExp(`\\b((?:University|Institute|College|Laboratory)[ \\t]+(?:of|for)[ \\t]+(?:Technology|${NAME_WORD})(?:[ \\t]+(?:(?:of|and|at)[ \\t]+)?${NAME_WORD}){0,3})`, "gu"), "Affiliation");
  all(new RegExp(`\\b((?:(?!The\\b)${NAME_WORD}[ \\t]+){1,4}(?:${PLACE})(?:[ \\t]+of[ \\t]+${NAME_WORD}(?:[ \\t]+and[ \\t]+${NAME_WORD})?)?)\\b`, "gu"), "Affiliation");
  // Usernames last: a name or an email says more about who it is.
  for (const login of [owner, ...people.map(person => person.login)]) if (login && !/\[bot\]$/.test(login)) add("Username", login);

  // "Jane Smith" also explains a lone "Smith": keep the short form as its own term.
  const names = [...found.values()].filter(item => item.kind === "Name" && item.text.includes(" "));
  for (const name of names) {
    const last = name.text.includes(",") ? name.text.split(",")[0] : name.text.split(" ").at(-1);
    if (last.length < 4) continue;
    const alone = redactParts(text, [{ text: name.text, n: 1 }, { text: last, n: 2 }]).filter(part => part.n === 2).length;
    if (alone) add("Name", last);
  }
  // "Institute of Technology" adds nothing when it only appears inside a longer name.
  const places = [...found.entries()].filter(([, item]) => item.kind === "Affiliation");
  for (const [key, item] of places) {
    const longer = places.filter(([other]) => other !== key && other.includes(key)).map(([, place]) => ({ text: place.text, n: 1 }));
    if (longer.length && !redactParts(text, [...longer, { text: item.text, n: 2 }]).some(part => part.n === 2)) found.delete(key);
  }
  const order = { Name: 0, Affiliation: 1, Email: 2, Username: 3 };
  return [...found.values()].sort((a, b) => order[a.kind] - order[b.kind] || b.text.includes(" ") - a.text.includes(" ") || b.count - a.count);
}

// The most telling terms that fit: many names never push out the institutions.
export function topIdentities(items, max) {
  if (items.length <= max) return items;
  const others = items.filter(item => item.kind !== "Name");
  const kept = new Set(others.slice(0, Math.floor(max * .4)));
  // A lone "Smith" that shows up often leaks more than one full name.
  for (const item of items.filter(item => item.kind === "Name").sort((a, b) => b.count - a.count)) if (kept.size < max) kept.add(item);
  for (const item of others) if (kept.size < max) kept.add(item);
  return items.filter(item => kept.has(item));
}

// ----- A README short enough to show, that keeps the parts naming people -----
const inline = text => text.slice(0, 4000)
  .replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g, "").replace(/\[\s*\](?:\([^)]*\)|\[[^\]]*\])/g, "")
  .replace(/\[([^\]]+)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1").replace(/<(https?:[^>]+|[^\s@>]+@[^>]+)>/g, "$1").replace(/<[^>]+>/g, "")
  .replace(/(\*\*|__|~~)(.*?)\1/g, "$2").replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, "$1$2").replace(/`+([^`]*)`+/g, "$1")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

export function readmeBlocks(markdown) {
  const blocks = [];
  const lines = String(markdown || "").slice(0, 60000).replace(/\r/g, "").replace(/<!--[\s\S]*?-->/g, "").split("\n");
  let paragraph = [];
  const flush = () => { const text = inline(paragraph.join(" ")); if (/[\p{L}\p{N}]/u.test(text)) blocks.push({ type: "p", text }); paragraph = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      flush();
      const code = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i]);
      if (code.some(row => row.trim())) blocks.push({ type: "pre", text: code.join("\n").replace(/^\n+|\s+$/g, "") });
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/.exec(line) || /^\s*<h([1-6])[^>]*>(.*?)<\/h\1>/i.exec(line);
    const under = !heading && line.trim() && /^(=+|-{3,})\s*$/.exec(lines[i + 1] || "") && !paragraph.length;
    if (heading || under) {
      flush();
      const text = inline(heading ? heading[2] : line);
      if (text) blocks.push({ type: "h", text });
      if (under) i++;
      continue;
    }
    if (!line.trim() || /^\s*(?:\|.*\||[-*_]{3,})\s*$/.test(line)) { flush(); continue; }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) { flush(); paragraph = [line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")]; continue; }
    paragraph.push(line.replace(/^\s*>\s?/, ""));
  }
  flush();
  return blocks;
}

const shorten = (text, terms, max) => {
  if (text.length <= max) return text;
  const hit = redactParts(text, terms).reduce((state, part) => state.done ? state : part.n ? { at: state.at, done: true } : { at: state.at + part.text.length }, { at: 0 });
  const start = hit.done && hit.at > max * .6 ? text.indexOf(" ", Math.max(0, hit.at - max / 2)) + 1 : 0;
  const end = start + max >= text.length ? text.length : text.lastIndexOf(" ", start + max);
  return (start ? "… " : "") + text.slice(start, end > start ? end : start + max) + (end < text.length ? " …" : "");
};
const excerptLines = (text, terms, max) => {
  const lines = text.split("\n").map(line => line.length > 160 ? line.slice(0, 160) + "…" : line);
  if (lines.length <= max) return lines.join("\n");
  const first = Math.max(0, lines.findIndex(line => redactParts(line, terms).some(part => part.n)) - 2);
  return lines.slice(Math.min(first, lines.length - max)).slice(0, max).join("\n");
};

export function readmeExcerpt(markdown, terms, { title = "", budget = 13 } = {}) {
  const blocks = readmeBlocks(markdown);
  const heading = blocks[0]?.type === "h" ? blocks.shift().text : title;
  const cost = block => block.type === "h" ? 2 : block.type === "pre" ? Math.min(5, block.text.split("\n").length) + 1 : Math.ceil(Math.min(block.text.length, 260) / 58) + 1;
  const named = block => redactParts(block.text, terms).some(part => part.n);
  const picked = new Set();
  let left = budget;
  const pick = (index) => {
    const above = blocks.slice(0, index).findLastIndex(block => block.type === "h");
    const wanted = [blocks[index].type !== "h" && above >= 0 ? above : -1, index].filter(i => i >= 0 && !picked.has(i));
    const total = wanted.reduce((sum, i) => sum + cost(blocks[i]), 0);
    if (total > left) return;
    left -= total;
    wanted.forEach(i => picked.add(i));
  };
  const intro = blocks.findIndex(block => block.type === "p");
  if (intro >= 0) pick(intro);
  blocks.forEach((block, i) => { if (block.type !== "h" && named(block)) pick(i); });
  blocks.forEach((block, i) => { if (block.type !== "h" && left > 3) pick(i); });
  return { title: heading, blocks: [...picked].sort((a, b) => a - b).map(i => ({ ...blocks[i], text: blocks[i].type === "pre" ? excerptLines(blocks[i].text, terms, 5) : shorten(blocks[i].text, terms, 260) })) };
}
export const fileExcerpt = (text, terms, max = 16) => excerptLines(String(text || "").replace(/\r/g, "").replace(/\t/g, "  ").trim(), terms, max);
