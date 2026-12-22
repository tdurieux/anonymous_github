// Every link between admin pages is built here, so a repository, a user, an
// error or a log line always leads to the same place. Installed on the shared
// session state as `adminTo`.
const enc = encodeURIComponent;
const quote = value => `"${String(value).replace(/[\\"]/g, c => "\\" + c)}"`;

export const adminTo = {
  repo: id => `/admin/repositories/${enc(id)}`,
  repos: filter => `/admin/repositories?${new URLSearchParams(filter)}`,
  user: name => `/admin/users/${enc(name)}`,
  // Records carry the internal _id; the user page takes it as "id:<_id>".
  userId: id => `/admin/users/id:${enc(id)}`,
  errors: ({ repoId, userId }) => `/admin/errors?q=${enc(repoId ? `repo:${repoId}` : `user:${userId}`)}`,
  logs: ({ repoId, userId, requestId, jobId }, range = "24h") => {
    const [field, value] = repoId ? ["repoId", repoId] : userId ? ["userId", userId] : requestId ? ["requestId", requestId] : ["jobId", jobId];
    return `/admin/logs?${new URLSearchParams({ q: `${field}:=${quote(value)}`, range })}`;
  },
  queue: (queue, search) => `/admin/queues?${new URLSearchParams({ ...(queue ? { queue } : {}), ...(search ? { search } : {}) })}`,
  emails: search => `/admin/emails?${new URLSearchParams({ search, period: "all" })}`,
  billing: user => `/admin/billing?${new URLSearchParams({ search: user })}`,
  conference: id => `/conference/${enc(id)}`,
};

// The jump box in the admin sidebar: find a repository or a user from any page.
export function installAdminJump(root, http, location, timers) {
  root.adminTo = adminTo;
  root.jump = { q: "", open: false, loading: false, items: [], index: 0 };
  let timer = null, version = 0;
  const run = async (q) => {
    const current = ++version;
    const flags = { ready: true, preparing: true, error: true, expired: true, removed: true };
    const [repos, users] = await Promise.all([
      http.get("/api/admin/repos", { params: { ...flags, search: q, limit: 5, sort: "lastView", direction: "desc" } }).catch(() => null),
      http.get("/api/admin/users", { params: { search: q, limit: 5, sort: "username", direction: "asc" } }).catch(() => null),
    ]);
    if (current !== version) return;
    const id = q.trim();
    const items = [
      ...(users?.data?.results || []).slice(0, 5).map(u => ({ kind: "User", label: u.username, sub: u.emails?.[0]?.email || "", href: adminTo.user(u.username) })),
      ...(repos?.data?.results || []).slice(0, 5).map(r => ({ kind: "Repository", label: r.repoId, sub: r.source?.repositoryName || "", href: adminTo.repo(r.repoId) })),
    ];
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) items.push({ kind: "Logs", label: "Trace this request", sub: id, href: adminTo.logs({ requestId: id }) });
    if (/^[a-f0-9]{24}$/.test(id)) items.push({ kind: "User", label: "User with this ID", sub: id, href: adminTo.userId(id) });
    items.push({ kind: "Errors", label: `Search errors for “${id}”`, sub: "", href: `/admin/errors?q=${enc(id)}` });
    items.push({ kind: "Logs", label: `Search logs for “${id}”`, sub: "", href: `/admin/logs?${new URLSearchParams({ q: quote(id), range: "24h" })}` });
    Object.assign(root.jump, { items, index: 0, loading: false, failed: !repos && !users });
  };
  root.jumpInput = (value) => {
    root.jump.q = value;
    timers.timeout.cancel(timer);
    if (!value.trim()) { version++; Object.assign(root.jump, { open: false, loading: false, items: [] }); return; }
    Object.assign(root.jump, { open: true, loading: true });
    timer = timers.timeout(() => run(value.trim()), 200);
  };
  root.jumpClose = () => { root.jump.open = false; };
  root.jumpGo = (item) => {
    if (!item) return;
    timers.timeout.cancel(timer); version++;
    Object.assign(root.jump, { q: "", open: false, loading: false, items: [] });
    document.activeElement?.blur?.();
    location.url(item.href);
  };
  root.jumpKey = (event) => {
    const { items, index, open } = root.jump;
    if (event.key === "Escape") { root.jumpClose(); return; }
    if (event.key === "Enter") { event.preventDefault(); if (open && !root.jump.loading) root.jumpGo(items[index]); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step || !items.length) return;
    event.preventDefault();
    Object.assign(root.jump, { open: true, index: (index + step + items.length) % items.length });
  };
}
