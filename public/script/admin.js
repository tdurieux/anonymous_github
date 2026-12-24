import { installEntityErrors } from "./admin-errors.js";
import { adminTo } from "./admin-links.js";
export { errorsAdminController } from "./admin-errors.js";
export { logsAdminController } from "./admin-logs.js";
import { reactive } from "vue";
import { createTimers, createListeners } from "./state.js";
import { statusGroup, duration, statusMsg, number as formatNumber, date as formatDate } from "./formatters.js";

// List loading for the admin tables. The status chips, filters and counts stay
// rendered while a page loads; until the first answer the table shows
// placeholder rows, and a reload keeps the current rows, marked busy.
function markListLoading(state) {
  state.listLoading = true;
  if (state.listLoaded === undefined) state.listLoaded = false;
}
function markListLoaded(state) {
  state.listLoading = false;
  state.listLoaded = true;
}

// One status filter model for every admin list (and the conference page):
// a single-select segmented control. One rule everywhere: "All N" is every
// record in the list, removed ones included, and selecting it shows exactly
// those N rows. The status chips partition All, so their counts add up to it.
// `flags()` returns the boolean status map the list already filters on.
export function installStatusSegments(state, { flags, keys, count, onChange = () => {} }) {
  state.segView = () => {
    const f = flags() || {};
    if (keys.every((k) => !!f[k])) return "all";
    const on = keys.filter((k) => !!f[k]);
    return on.length === 1 ? on[0] : "custom";
  };
  state.setSegView = (view) => {
    const f = flags();
    if (!f) return;
    for (const k of keys) f[k] = view === "all" ? true : k === view;
    onChange();
  };
  state.segCount = (view) => view === "all" ? keys.reduce((n, k) => n + count(k), 0) : count(view);
  // Saved preferences from the old "All hides removed" model come back as a
  // mixed selection; fold them into All so one chip is always selected.
  if (flags() && state.segView() === "custom") for (const k of keys) flags()[k] = true;
}

// The address holds a list's filters, so links from other pages open it filtered
// and a filtered list can be shared. `read(params)` applies an address, `write()`
// returns the parameters that differ from the defaults.
function installListUrl(state, location, path, { read, write }) {
  let last = null;
  state.syncUrl = () => {
    const query = new URLSearchParams(write()).toString();
    const url = path + (query ? "?" + query : "");
    if (url === location.url()) return;
    last = url;
    location.replace(url);
  };
  state.on("routeUpdate", () => {
    if (location.path().replace(/\/$/, "") !== path || location.url() === last) return;
    last = location.url();
    read(location.search() || {});
  });
  read(location.search() || {});
}
const REPO_STATUSES = ["ready", "preparing", "error", "expired", "removed"];
const failure = (error) => statusMsg(error?.data?.error || error?.body?.error || "") || "The server did not accept the request.";

// Everything an admin can do to a repository, the same on the list, the user
// page and the repository page. `reload()` refreshes the page afterwards.
function installRepoActions(state, http, reload) {
  const notify = (title, body = "") => {
    const toast = reactive({ title, date: new Date(), body });
    state.toasts.push(toast);
    return toast;
  };
  const refresh = async (repo) => {
    const toast = notify(`Refreshing ${repo.repoId}…`);
    try {
      const res = await http.post(`/api/repo/${repo.repoId}/refresh`);
      toast.title = res.data?.status === "ready" ? `${repo.repoId} is up to date.` : `${repo.repoId} is being refreshed.`;
    } catch (error) { toast.title = `Could not refresh ${repo.repoId}.`; toast.body = failure(error); }
  };
  const clearCache = (repo) => http.delete("/api/admin/repos/" + repo.repoId)
    .then(() => { notify(`Clearing the cache of ${repo.repoId}.`); }, (error) => { notify(`Could not clear the cache of ${repo.repoId}.`, failure(error)); });
  const remove = (repo) => http.delete("/api/repo/" + repo.repoId + "/")
    .then(() => { notify(`Removing ${repo.repoId}.`); }, (error) => { notify(`Could not remove ${repo.repoId}.`, failure(error)); });
  const run = async (repos, question, action) => {
    if (!repos.length || (question && !confirm(question))) return;
    await Promise.all(repos.map(action));
    reload();
  };
  state.updateRepository = (repo) => run([repo], "", refresh);
  state.removeCache = (repo) => run([repo], `Clear the cached files of ${repo.repoId}? They are downloaded again on the next visit.`, clearCache);
  state.removeRepository = (repo) => run([repo], `Remove ${repo.repoId}? Its public page stops working.`, remove);

  state.selected = {};
  state.allSelected = false;
  state.selectAllOnPage = () => {
    state.allSelected = !state.allSelected;
    (state.filteredRepositories || state.repositories).forEach((r) => { state.selected[r.repoId] = state.allSelected; });
  };
  state.selectedRepos = () => (state.repositories || []).filter((r) => state.selected[r.repoId]);
  state.selectedCount = () => state.selectedRepos().length;
  state.clearSelection = () => { state.selected = {}; state.allSelected = false; };
  const bulk = (question, action) => { const repos = state.selectedRepos(); return run(repos, question(repos.length), action).then(state.clearSelection); };
  state.bulkRefresh = () => bulk((n) => `Refresh ${n} repositories?`, refresh);
  state.bulkRemoveCache = () => bulk((n) => `Clear the cache of ${n} repositories?`, clearCache);
  state.bulkRemove = () => bulk((n) => `Remove ${n} repositories? Their public pages stop working.`, remove);

  state.repoColumns = [
    { key: "repo", label: "Repository", sort: state.showOwner ? "source.repositoryName" : "source.fullName" },
    ...(state.showOwner ? [{ key: "owner", label: "Owner", cls: "adm-owner" }] : []),
    { key: "status", label: "Status", sort: "status", cls: "adm-status" },
    { key: "views", label: "Views", sort: "pageView", cls: "num adm-views" },
    { key: "date", label: "Anonymized", sort: "anonymizeDate", cls: "adm-date" },
  ];
}

// Page setup functions run inside Vue effect scopes.
export const repositoriesAdminController = function (state, http, location) {
      const timers = createTimers();
      const listen = createListeners();
      state.showOwner = true;
      state.Math = Math;
      state.watch("user.status", () => {
        if (state.user == null) {
          location.url("/");
        }
      });
      if (state.user == null) {
        location.url("/");
      }

      state.repositories = [];
      state.total = -1;
      state.listLoaded = false;
      state.listLoading = true;
      state.totalPage = 0;
      state.statusCounts = [];
      state.totalSize = 0;

      // Slash-to-focus the search input
      const searchKeyHandler = (e) => {
        if (e.key === "/" && !["INPUT","TEXTAREA","SELECT"].includes(document.activeElement?.tagName)) {
          e.preventDefault();
          const el = document.querySelector('.admin-filter-toolbar input[type="search"]');
          el && el.focus();
        }
      };
      listen(document, "keydown", searchKeyHandler);
      state.on("dispose", () => document.removeEventListener("keydown", searchKeyHandler));

      state.clearFilter = (key) => {
        if (key === "dateRange") { state.query.dateFrom = ""; state.query.dateTo = ""; }
        else state.query[key] = "";
        state.query.page = 1;
      };
      state.chips = [];
      const recomputeChips = () => {
        const out = [];
        if (state.query.owner) out.push({ key: "owner", label: "Owner", value: state.query.owner });
        if (state.query.conference) out.push({ key: "conference", label: "Conference", value: state.query.conference });
        state.chips = out;
      };

      state.statusCountFor = (s) => {
        const row = (state.statusCounts || []).find((c) => c._id === s);
        return row ? row.count : 0;
      };

      state.sortBy = (field) => {
        if (state.query.sort === field) {
          state.query.direction = state.query.direction === "asc" ? "desc" : "asc";
        } else {
          state.query.sort = field;
          state.query.direction = "desc";
        }
        state.query.page = 1;
      };
      state.sortIcon = (field) =>
        state.query.sort === field
          ? (state.query.direction === "asc" ? "fa-arrow-up" : "fa-arrow-down")
          : "";

      const reposAdminPrefsKey = "admin.repos.filterPrefs";
      const reposAdminDefaults = {
        page: 1,
        limit: 25,
        sort: "lastView",
        direction: "desc",
        search: "",
        owner: "",
        conference: "",
        dateFrom: "",
        dateTo: "",
        ready: true,
        expired: true,
        removed: true,
        error: true,
        preparing: true,
      };
      // Only how the list is shown is remembered. What it shows comes from the address.
      const { limit, sort, direction } = { ...reposAdminDefaults, ...loadFilterPrefs(reposAdminPrefsKey) };
      const defaults = { ...reposAdminDefaults, limit, sort, direction };
      state.query = { ...defaults };
      installListUrl(state, location, "/admin/repositories", {
        read: (params) => {
          Object.assign(state.query, defaults, Object.fromEntries(["owner", "conference", "search", "sort", "direction"].filter((key) => params[key]).map((key) => [key, String(params[key])])));
          state.query.page = Math.max(1, parseInt(params.page, 10) || 1);
          if (REPO_STATUSES.includes(params.status)) for (const key of REPO_STATUSES) state.query[key] = key === params.status;
        },
        write: () => {
          const out = {};
          for (const key of ["owner", "conference", "search"]) if (state.query[key]) out[key] = state.query[key];
          if (state.segView() !== "all") out.status = state.segView();
          if (Number(state.query.page) > 1) out.page = state.query.page;
          return out;
        },
      });
      state.hasRepoFilters = () => !!(state.query.search || state.query.owner || state.query.conference || state.segView() !== "all");
      state.clearRepoFilters = () => Object.assign(state.query, Object.fromEntries(REPO_STATUSES.map((key) => [key, true])), { search: "", owner: "", conference: "", page: 1 });
      installRepoActions(state, http, () => { getRepositories(); getStatusCounts(); });

      // -------- export --------
      state.exportCsv = () => {
        const params = new URLSearchParams(
          Object.entries(state.query).filter(([, v]) => v !== "" && v !== false && v != null)
        );
        params.set("format", "csv");
        params.set("limit", "10000");
        window.open("/api/admin/repos?" + params.toString(), "_blank");
      };

      state.filtersOpen = false;
      state.fetchError = null;
      function getRepositories() {
        state.fetchError = null;
        markListLoading(state);
        http.get("/api/admin/repos", { params: state.query }).finally(() => markListLoaded(state)).then(
          (res) => {
            state.total = res.data.total;
            state.totalPage = Math.ceil(res.data.total / state.query.limit);
            state.repositories = res.data.results;
            state.clearSelection();
          },
          (err) => {
            state.fetchError = (err && err.data && err.data.error) || "Failed to load repositories";
            console.error(err);
          }
        );
      }
      // Status chips always show real totals: the list endpoint counts only within the
      // active status filter, so ask again with every status enabled (one row).
      function getStatusCounts() {
        const params = Object.assign({}, state.query, { page: 1, limit: 1, ready: true, expired: true, removed: true, error: true, preparing: true });
        http.get("/api/admin/repos", { params }).then((res) => {
          state.statusCounts = res.data.statusCounts || [];
          state.totalSize = res.data.totalSize || 0;
        }, () => {});
      }
      installStatusSegments(state, {
        flags: () => state.query,
        keys: REPO_STATUSES,
        count: (k) => k === "preparing" ? state.statusCountFor("preparing") + state.statusCountFor("download")
          : k === "expired" ? state.statusCountFor("expired") + state.statusCountFor("expiring")
          : k === "removed" ? state.statusCountFor("removed") + state.statusCountFor("removing")
          : state.statusCountFor(k),
        onChange: () => { state.query.page = 1; },
      });
      getRepositories();
      getStatusCounts();

      let timeClear = null;
      state.watch(
        "query",
        () => {
          timers.timeout.cancel(timeClear);
          markListLoading(state);
          timeClear = timers.timeout(() => { state.syncUrl(); getRepositories(); getStatusCounts(); }, 300);
          saveFilterPrefs(reposAdminPrefsKey, { limit: state.query.limit, sort: state.query.sort, direction: state.query.direction });
          recomputeChips();
        },
        true
      );
      recomputeChips();
    };

// Admin › one repository: its state, settings, jobs and errors, and what can be done to it.
export const repositoryAdminController = function (state, http, location, params) {
  state.watch("user.status", () => { if (state.user == null) location.url("/"); });
  if (state.user == null) { location.url("/"); return; }
  const timers = createTimers();
  const repoId = params.repoId, base = "/api/admin/repos/" + encodeURIComponent(repoId);
  state.repoId = repoId;
  state.repo = null;
  state.repoLoading = true;
  state.repoError = "";
  state.github = null;
  state.githubLoading = false;
  let disposed = false;
  state.on("dispose", () => { disposed = true; });
  state.loadRepo = async () => {
    state.repoLoading = true;
    try {
      const res = await http.get(base);
      if (disposed) return;
      state.repo = res.data; state.repoId = res.data.repoId || repoId; state.repoError = "";
      // A job is under way: look again until it settles.
      if (["preparing", "download", "queue", "removing"].includes(res.data.status)) timers.timeout(state.loadRepo, 5000);
    } catch (error) {
      if (!disposed) state.repoError = error?.status === 404 ? "No repository has this ID." : "Could not load this repository.";
    } finally { if (!disposed) state.repoLoading = false; }
  };
  state.fetchGithubInfo = async () => {
    state.githubLoading = true;
    try { const res = await http.get(base + "/github"); state.github = res.data; }
    catch (error) { state.github = { error: failure(error) }; }
    finally { state.githubLoading = false; }
  };
  installRepoActions(state, http, state.loadRepo);
  installEntityErrors(state, http, () => ({ repoId }));
  state.loadRepo();
  state.loadEntityErrors();
};

export const usersAdminController = function (state, http, location) {
      const timers = createTimers();
      const listen = createListeners();
      state.Math = Math;
      state.watch("user.status", () => {
        if (state.user == null) {
          location.url("/");
        }
      });
      if (state.user == null) {
        location.url("/");
      }

      state.users = [];
      state.total = -1;
      state.listLoaded = false;
      state.listLoading = true;
      state.totalPage = 0;
      state.statusCounts = [];
      state.selected = {};
      state.allSelected = false;

      const searchKeyHandler = (e) => {
        if (e.key === "/" && !["INPUT","TEXTAREA","SELECT"].includes(document.activeElement?.tagName)) {
          e.preventDefault();
          const el = document.querySelector('.admin-filter-toolbar input[type="search"]');
          el && el.focus();
        }
      };
      listen(document, "keydown", searchKeyHandler);
      state.on("dispose", () => document.removeEventListener("keydown", searchKeyHandler));

      state.clearFilter = (key) => {
        if (key === "dateRange") { state.query.dateFrom = ""; state.query.dateTo = ""; }
        else state.query[key] = "";
        state.query.page = 1;
      };
      state.chips = [];
      const recomputeChipsUsers = () => {
        const out = [];
        if (state.query.role) out.push({ key: "role", label: "Role", value: state.query.role });
        state.chips = out;
      };

      state.statusCountFor = (s) => {
        const row = (state.statusCounts || []).find((c) => c._id === s);
        return row ? row.count : 0;
      };

      state.sortBy = (field) => {
        if (state.query.sort === field) {
          state.query.direction = state.query.direction === "asc" ? "desc" : "asc";
        } else {
          state.query.sort = field;
          state.query.direction = "desc";
        }
        state.query.page = 1;
      };
      state.sortIcon = (field) =>
        state.query.sort === field
          ? (state.query.direction === "asc" ? "fa-arrow-up" : "fa-arrow-down")
          : "";

      const usersAdminPrefsKey = "admin.users.filterPrefs";
      const usersAdminDefaults = {
        page: 1,
        limit: 25,
        sort: "username",
        direction: "asc",
        search: "",
        status: "",
        role: "",
        dateFrom: "",
        dateTo: "",
      };
      const { limit, sort, direction } = { ...usersAdminDefaults, ...loadFilterPrefs(usersAdminPrefsKey) };
      const defaults = { ...usersAdminDefaults, limit, sort, direction };
      state.query = { ...defaults };
      installListUrl(state, location, "/admin/users", {
        read: (params) => {
          Object.assign(state.query, defaults, Object.fromEntries(["search", "status", "role", "sort", "direction"].filter((key) => params[key]).map((key) => [key, String(params[key])])));
          // A link that sorts by date means newest first.
          if (params.sort && !params.direction) state.query.direction = "desc";
          state.query.page = Math.max(1, parseInt(params.page, 10) || 1);
        },
        write: () => {
          const out = {};
          for (const key of ["search", "status", "role"]) if (state.query[key]) out[key] = state.query[key];
          if (Number(state.query.page) > 1) out.page = state.query.page;
          return out;
        },
      });

      state.selectAllOnPage = () => {
        state.allSelected = !state.allSelected;
        state.users.forEach((u) => {
          state.selected[u.username] = state.allSelected;
        });
      };
      state.selectedCount = () =>
        Object.values(state.selected || {}).filter(Boolean).length;
      state.selectedUsers = () =>
        state.users.filter((u) => state.selected[u.username]);

      state.banUser = (u) => {
        if (!confirm(`Ban ${u.username}? Their repositories are removed.`)) return;
        http
          .post(`/api/admin/users/${u.username}/ban`)
          .then(getUsers, (err) => console.error(err));
      };
      state.activateUser = (u) => {
        http
          .post(`/api/admin/users/${u.username}/activate`)
          .then(getUsers, (err) => console.error(err));
      };
      state.bulkBan = () => {
        const users = state.selectedUsers();
        if (!users.length) return;
        if (!confirm(`Ban ${users.length} users? Their repositories are removed.`)) return;
        Promise.all(users.map((u) => http.post(`/api/admin/users/${u.username}/ban`).catch((err) => console.error(err)))).then(getUsers);
      };

      state.exportCsv = () => {
        const params = new URLSearchParams(
          Object.entries(state.query).filter(([, v]) => v !== "" && v !== false && v != null)
        );
        params.set("format", "csv");
        params.set("limit", "10000");
        window.open("/api/admin/users?" + params.toString(), "_blank");
      };

      state.fetchError = null;
      function getUsers() {
        state.fetchError = null;
        markListLoading(state);
        http.get("/api/admin/users", { params: state.query }).finally(() => markListLoaded(state)).then(
          (res) => {
            state.total = res.data.total;
            state.totalPage = Math.ceil(res.data.total / state.query.limit);
            state.users = res.data.results;
            if (!state.query.status) state.statusCounts = res.data.statusCounts || [];
            state.selected = {};
            state.allSelected = false;
          },
          (err) => {
            state.fetchError = (err && err.data && err.data.error) || "Failed to load users";
            console.error(err);
          }
        );
      }
      // The list counts within its status filter; the chips show every status.
      function getUserCounts() {
        if (!state.query.status) return;
        http.get("/api/admin/users", { params: { ...state.query, status: "", page: 1, limit: 1 } }).then((res) => { state.statusCounts = res.data.statusCounts || []; }, () => {});
      }
      getUsers();
      getUserCounts();

      let timeClear = null;
      state.watch(
        "query",
        () => {
          timers.timeout.cancel(timeClear);
          markListLoading(state);
          timeClear = timers.timeout(() => { state.syncUrl(); getUsers(); getUserCounts(); }, 300);
          saveFilterPrefs(usersAdminPrefsKey, { limit: state.query.limit, sort: state.query.sort, direction: state.query.direction });
          recomputeChipsUsers();
        },
        true
      );
      recomputeChipsUsers();
    };

export const userAdminController = function (state, http, location, params) {
      state.showOwner = false;
      markListLoading(state);
      state.watch("user.status", () => {
        if (state.user == null) {
          location.url("/");
        }
      });
      if (state.user == null) {
        location.url("/");
      }

      state.userInfo;
      state.repositories = [];
      state.search = "";
      const adminUserPrefsKey = "admin.user.filterPrefs";
      const adminUserDefaults = {
        filters: { status: { ready: true, expired: true, removed: true, error: true, preparing: true } },
        sort: "anonymizeDate",
        direction: "desc",
      };
      const savedAdminUserPrefs = loadFilterPrefs(adminUserPrefsKey) || {};
      state.filters = {
        status: Object.assign(
          {},
          adminUserDefaults.filters.status,
          (savedAdminUserPrefs.filters && savedAdminUserPrefs.filters.status) || {}
        ),
      };
      state.query = {
        sort: savedAdminUserPrefs.sort || adminUserDefaults.sort,
        direction: savedAdminUserPrefs.direction || adminUserDefaults.direction,
      };
      state.orderBy = (state.query.direction === "asc" ? "" : "-") + state.query.sort;

      state.sortBy = (field) => {
        if (state.query.sort === field) {
          state.query.direction = state.query.direction === "asc" ? "desc" : "asc";
        } else {
          state.query.sort = field;
          state.query.direction = "desc";
        }
        state.orderBy = (state.query.direction === "asc" ? "" : "-") + state.query.sort;
      };
      state.sortIcon = (field) =>
        state.query.sort === field
          ? (state.query.direction === "asc" ? "fa-arrow-up" : "fa-arrow-down")
          : "";

      state.watch("query", () => {
        saveFilterPrefs(adminUserPrefsKey, {
          filters: state.filters,
          sort: state.query.sort,
          direction: state.query.direction,
        });
      }, true);
      state.watch(
        "filters",
        () => {
          saveFilterPrefs(adminUserPrefsKey, {
            filters: state.filters,
            sort: state.query.sort,
            direction: state.query.direction,
          });
        },
        true
      );

      state.statusCountFor = (s) => {
        return (state.repositories || []).filter((r) => statusGroup(r.status) === s).length;
      };
      installStatusSegments(state, {
        flags: () => state.filters.status,
        keys: ["ready", "preparing", "error", "expired", "removed"],
        count: (k) => state.statusCountFor(k),
      });

      state.repoFiler = (repo) => {
        if (state.filters.status[statusGroup(repo.status)] == false) return false;

        const search = state.search.trim().toLowerCase();
        return !search || [repo.source?.fullName, repo.repoId, repo.statusMessage, repo.conference].some((value) => String(value || "").toLowerCase().includes(search));
      };

      state.hasRepoFilters = () => !!state.search || state.segView() !== "all";
      state.clearRepoFilters = () => { state.search = ""; state.setSegView("all"); };
      installRepoActions(state, http, () => getUserRepositories(params.username));

      // -------- export --------
      state.exportCsv = () => {
        const filtered = (state.filteredRepositories || state.repositories);
        const columns = ["repoId", "status", "statusMessage", "pageView", "anonymizeDate", "source.fullName", "conference", "size.storage"];
        const header = columns.join(",");
        const rows = filtered.map((r) =>
          [r.repoId, r.status, r.statusMessage || "", r.pageView || 0, r.anonymizeDate || "", (r.source && r.source.fullName) || "", r.conference || "", (r.size && r.size.storage) || 0]
            .map((v) => { const s = String(v == null ? "" : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; })
            .join(",")
        );
        const blob = new Blob([header + "\n" + rows.join("\n")], { type: "text/csv" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = params.username + "-repositories.csv";
        a.click();
      };

      function getUserRepositories(username) {
        http.get("/api/admin/users/" + username + "/repos", {}).finally(() => markListLoaded(state)).then(
          (res) => {
            state.repositories = res.data;
          },
          (err) => {
            console.error(err);
          }
        );
      }
      function getUser(username) {
        http.get("/api/admin/users/" + username, {}).then(
          (res) => {
            state.userInfo = res.data;
            state.loadEntityErrors();
          },
          (err) => {
            console.error(err);
          }
        );
      }
      // Issues whose records carry this user's internal _id (#991).
      installEntityErrors(state, http, () => /^[a-f0-9]{24}$/.test(state.userInfo?._id || "") ? { userId: state.userInfo._id } : null);
      getUser(params.username);
      getUserRepositories(params.username);

      state.banUser = () => {
        if (!confirm(`Ban ${state.userInfo?.username || params.username}? Their repositories are removed.`)) return;
        http
          .post(`/api/admin/users/${params.username}/ban`)
          .then(() => getUser(params.username), (err) => console.error(err));
      };
      state.activateUser = () => {
        http
          .post(`/api/admin/users/${params.username}/activate`)
          .then(() => getUser(params.username), (err) => console.error(err));
      };
      state.promoteUser = () => {
        if (!confirm(`Promote ${params.username} to admin?`)) return;
        http
          .post(`/api/admin/users/${params.username}/promote`)
          .then(() => getUser(params.username), (err) => console.error(err));
      };
      state.demoteUser = () => {
        if (!confirm(`Remove admin privileges from ${params.username}?`)) return;
        http
          .post(`/api/admin/users/${params.username}/demote`)
          .then(() => getUser(params.username), (err) => console.error(err));
      };

      state.tokens = [];
      state.tokenForm = { name: "", plaintext: null };

      function loadTokens() {
        http.get("/api/admin/tokens").then(
          (res) => {
            state.tokens = res.data || [];
          },
          (err) => {
            if (err.status !== 401 && err.status !== 403) console.error(err);
          }
        );
      }
      loadTokens();

      state.createToken = () => {
        if (!state.tokenForm.name) return;
        http
          .post("/api/admin/tokens", { name: state.tokenForm.name })
          .then(
            (res) => {
              state.tokenForm.plaintext = res.data.token;
              state.tokenForm.name = "";
              loadTokens();
            },
            (err) => console.error(err)
          );
      };

      state.revokeToken = (t) => {
        if (!confirm(`Revoke token "${t.name}"?`)) return;
        http.delete("/api/admin/tokens/" + t.id).then(
          () => loadTokens(),
          (err) => console.error(err)
        );
      };

      state.getGitHubRepositories = (force) => {
        http
          .get(`/api/user/${state.userInfo.username}/all_repositories`, {
            params: { force: "1" },
          })
          .then((res) => {
            state.userInfo.repositories = res.data;
          });
      };
    };

export const conferencesAdminController = function (state, http, location) {
      const timers = createTimers();
      const listen = createListeners();
      state.Math = Math;
      state.watch("user.status", () => {
        if (state.user == null) {
          location.url("/");
        }
      });
      if (state.user == null) {
        location.url("/");
      }

      state.conferences = [];
      state.total = -1;
      state.listLoaded = false;
      state.listLoading = true;
      state.totalPage = 0;
      state.statusCounts = [];

      const searchKeyHandler = (e) => {
        if (e.key === "/" && !["INPUT","TEXTAREA","SELECT"].includes(document.activeElement?.tagName)) {
          e.preventDefault();
          const el = document.querySelector('.admin-filter-toolbar input[type="search"]');
          el && el.focus();
        }
      };
      listen(document, "keydown", searchKeyHandler);
      state.on("dispose", () => document.removeEventListener("keydown", searchKeyHandler));

      state.clearFilter = (key) => {
        if (key === "dateRange") { state.query.dateFrom = ""; state.query.dateTo = ""; }
        else state.query[key] = "";
        state.query.page = 1;
      };
      state.chips = [];
      const recomputeChipsConf = () => {
        const out = [];
        if (state.query.dateFrom || state.query.dateTo) out.push({ key: "dateRange", label: "Date", value: (state.query.dateFrom || "…") + " – " + (state.query.dateTo || "…") });
        state.chips = out;
      };

      state.statusCountFor = (s) => {
        const row = (state.statusCounts || []).find((c) => c._id === s);
        return row ? row.count : 0;
      };

      state.toggleSortDirection = () => {
        state.query.direction = state.query.direction === "asc" ? "desc" : "asc";
      };
      state.sortBy = (field) => {
        if (state.query.sort === field) {
          state.query.direction = state.query.direction === "asc" ? "desc" : "asc";
        } else {
          state.query.sort = field;
          state.query.direction = "desc";
        }
        state.query.page = 1;
      };
      state.sortIcon = (field) =>
        state.query.sort === field
          ? (state.query.direction === "asc" ? "fa-arrow-up" : "fa-arrow-down")
          : "";

      const confAdminPrefsKey = "admin.conferences.filterPrefs";
      const confAdminDefaults = {
        page: 1,
        limit: 25,
        sort: "name",
        direction: "asc",
        search: "",
        dateFrom: "",
        dateTo: "",
        ready: true,
        expired: true,
        removed: true,
        error: true,
        preparing: true,
      };
      const savedConfAdminPrefs = loadFilterPrefs(confAdminPrefsKey) || {};
      state.query = Object.assign({}, confAdminDefaults, savedConfAdminPrefs, {
        page: 1,
        search: "",
      });

      // pre-fill filters from URL ?search=
      const urlParams = location.search();
      if (urlParams.search) state.query.search = urlParams.search;

      // -------- presets --------
      const confPresetsKey = "admin.conferences.presets";
      state.presets = JSON.parse(localStorage.getItem(confPresetsKey) || "[]");
      state.savePreset = () => {
        const name = window.prompt("Preset name:");
        if (!name) return;
        const snapshot = Object.assign({}, state.query);
        delete snapshot.page;
        state.presets = (state.presets || []).filter((p) => p.name !== name);
        state.presets.push({ name, query: snapshot });
        localStorage.setItem(confPresetsKey, JSON.stringify(state.presets));
      };
      state.applyPreset = (p) => {
        Object.assign(state.query, p.query, { page: 1 });
      };
      state.deletePreset = (p) => {
        state.presets = (state.presets || []).filter((x) => x.name !== p.name);
        localStorage.setItem(confPresetsKey, JSON.stringify(state.presets));
      };

      state.removeConference = (conference) => {
        if (!confirm("Remove conference " + conference.conferenceID + "?")) return;
        http.delete("/api/admin/conferences/" + conference.conferenceID).then(
          () => getConferences(),
          (err) => console.error(err)
        );
      };

      state.exportCsv = () => {
        const params = new URLSearchParams(
          Object.entries(state.query).filter(([, v]) => v !== "" && v !== false && v != null)
        );
        params.set("format", "csv");
        params.set("limit", "10000");
        window.open("/api/admin/conferences?" + params.toString(), "_blank");
      };

      state.fetchError = null;
      function getConferences() {
        state.fetchError = null;
        markListLoading(state);
        http.get("/api/admin/conferences", { params: state.query }).finally(() => markListLoaded(state)).then(
          (res) => {
            state.total = res.data.total;
            state.totalPage = Math.ceil(res.data.total / state.query.limit);
            state.conferences = res.data.results;
            state.statusCounts = res.data.statusCounts || [];
          },
          (err) => {
            state.fetchError = (err && err.data && err.data.error) || "Failed to load conferences";
            console.error(err);
          }
        );
      }
      installStatusSegments(state, {
        flags: () => state.query,
        keys: ["ready", "preparing", "error", "expired", "removed"],
        count: (k) => state.statusCountFor(k),
        onChange: () => { state.query.page = 1; },
      });
      getConferences();

      let timeClear = null;
      state.watch(
        "query",
        () => {
          timers.timeout.cancel(timeClear);
          markListLoading(state);
          timeClear = timers.timeout(getConferences, 500);
          const { page, search, ...persisted } = state.query;
          saveFilterPrefs(confAdminPrefsKey, persisted);
          recomputeChipsConf();
        },
        true
      );
      recomputeChipsConf();
    };

export const queuesAdminController = function (state, http, location, interval, timeout) {
      const timers = createTimers();
      state.watch("user.status", () => {
        if (state.user == null) location.url("/");
      });
      if (state.user == null) location.url("/");

      state.queueList = [];
      state.jobs = [];
      state.selectedQueue = "download";
      state.selectedStats = null;
      state.range = "1h";
      state.allStates = ["active", "waiting", "delayed", "failed", "completed"];
      state.stateFilter = { active: true, waiting: true, delayed: true, failed: true, completed: true };
      installStatusSegments(state, {
        flags: () => state.stateFilter,
        keys: state.allStates,
        count: (k) => (state.jobs || []).filter((j) => j._state === k).length,
        onChange: () => state.syncUrl(),
      });
      state.query = {
        search: "",
        autoRefresh: true,
      };

      state.selectQueue = (key) => {
        state.selectedQueue = key;
        state.syncUrl();
        getQueues();
        getMetrics();
      };
      installListUrl(state, location, "/admin/queues", {
        read: (params) => {
          const queue = ["download", "remove", "cache"].includes(params.queue) ? params.queue : "download";
          state.query.search = typeof params.search === "string" ? params.search : "";
          for (const key of state.allStates) state.stateFilter[key] = !state.allStates.includes(params.state) || key === params.state;
          if (queue !== state.selectedQueue) state.selectQueue(queue);
        },
        write: () => ({ ...(state.selectedQueue !== "download" ? { queue: state.selectedQueue } : {}), ...(state.query.search ? { search: state.query.search } : {}),
          ...(state.segView() !== "all" ? { state: state.segView() } : {}) }),
      });

      state.filteredJobs = () => {
        return (state.jobs || []).filter((j) => state.stateFilter[j._state]);
      };

      state.jobRepoId = (job) => job?.data?.repoId || String(job?.id || "").replace(/^repo-/, "");

      state.jobProgressPct = (job) => {
        // A completed job is done whatever its last reported progress was (an empty bar beside "Completed" reads as stalled).
        if (job?._state === "completed") return 100;
        if (job && job.progress && typeof job.progress === "object" && typeof job.progress.percent === "number") {
          return Math.max(0, Math.min(100, Math.round(job.progress.percent)));
        }
        if (typeof job.progress === "number") {
          return Math.max(0, Math.min(100, Math.round(job.progress)));
        }
        return null;
      };

      // The Detail column: the stage an active job reports, or why a failed job failed; a dash otherwise.
      const JOB_STAGES = { get_files: "Fetching files", download: "Downloading", downloading: "Downloading", anonymize: "Anonymizing", anonymizing: "Anonymizing", ready: "Ready", removing: "Removing", preparing: "Preparing" };
      state.jobDetail = (job) => {
        if (job?._state === "failed") return statusMsg(job.failedReason || "") || "Failed";
        const stage = job?.progress && typeof job.progress === "object" ? job.progress.status : null;
        if (job?._state === "active" && stage) return JOB_STAGES[stage] || statusMsg(stage);
        return "—";
      };

      state.jobDuration = (job) => {
        if (!job.processedOn) return "—";
        const end = job.finishedOn || Date.now();
        return duration(end - job.processedOn);
      };

      state.metricsPoints = [];

      state.setRange = (r) => {
        state.range = r;
        getMetrics();
      };

      function getQueues() {
        const params = {
          queue: state.selectedQueue,
          search: state.query.search,
        };
        http.get("/api/admin/queues", { params }).then(
          (res) => {
            state.queueList = res.data.queues || [];
            state.jobs = res.data.jobs || [];
            state.selectedStats = state.queueList.find((q) => q.key === state.selectedQueue) || state.queueList[0] || null;
          },
          (err) => console.error(err)
        );
      }

      function getMetrics() {
        http.get("/api/admin/queues/metrics", {
          params: { queue: state.selectedQueue, range: state.range }
        }).then(
          (res) => {
            state.metricsPoints = res.data.points || [];
          },
          (err) => console.error(err)
        );
      }
      getQueues();
      getMetrics();

      const stop = interval(() => {
        if (state.query.autoRefresh) {
          getQueues();
          getMetrics();
        }
      }, 15000);
      state.on("dispose", () => interval.cancel(stop));

      state.refreshNow = function () { getQueues(); getMetrics(); };

      function apiError(err) {
        const msg = (err && err.data && (err.data.message || err.data.error)) || "Request failed";
        state.actionError = msg;
        timeout(() => { state.actionError = null; }, 5000);
        console.error(err);
      }

      state.actionError = null;

      state.removeJob = (job) => {
        http.delete(`/api/admin/queue/${state.selectedQueue}/${job.id}`).then(getQueues, apiError);
      };

      state.retryJob = (job) => {
        http.post(`/api/admin/queue/${state.selectedQueue}/${job.id}`).then(getQueues, apiError);
      };

      state.retryFailed = () => {
        if (!confirm(`Retry all failed jobs in ${state.selectedQueue}?`)) return;
        http.post(`/api/admin/queue/${state.selectedQueue}/retry-failed`).then(getQueues, (err) => console.error(err));
      };

      state.drainSelected = () => {
        if (!confirm(`Drain the ${state.selectedQueue} queue?`)) return;
        http.post(`/api/admin/queue/${state.selectedQueue}/drain`).then(getQueues, (err) => console.error(err));
      };

      state.togglePause = () => {
        const action = state.selectedStats && state.selectedStats.paused ? "resume" : "pause";
        http.post(`/api/admin/queue/${state.selectedQueue}/${action}`).then(getQueues, (err) => console.error(err));
      };

      state.emptyQueue = () => {
        if (!confirm(`Empty the ${state.selectedQueue} queue? This removes ALL jobs.`)) return;
        http.post(`/api/admin/queue/${state.selectedQueue}/empty`).then(getQueues, (err) => console.error(err));
      };

      state.pauseAll = () => {
        if (!confirm("Pause all queues?")) return;
        http.post("/api/admin/queues/pause-all").then(getQueues, (err) => console.error(err));
      };

      let searchClear = null;
      state.watch("query.search", (value, previous) => {
        if (value === previous) return;
        timers.timeout.cancel(searchClear);
        searchClear = timers.timeout(() => { state.syncUrl(); getQueues(); }, 350);
      });
      state.expanded = {};
      state.toggleJob = (job, event) => {
        if (event?.target?.closest?.("a, button")) return; // links and buttons in the row do their own thing
        state.expanded[job.id] = !state.expanded[job.id];
      };

      state.humanTime = (ts) => {
        if (!ts) return "";
        const d = new Date(ts);
        return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
          + " " + d.toLocaleDateString([], { month: "short", day: "numeric" });
      };

      state.delayCountdown = (ts) => {
        if (!ts) return "";
        var remaining = Math.max(0, Math.ceil((ts - Date.now()) / 1000));
        if (remaining <= 0) return "resuming soon";
        var min = Math.floor(remaining / 60);
        var sec = remaining % 60;
        return "in " + (min > 0 ? min + "m " + sec + "s" : sec + "s");
      };

      // Minute samples fold into at most 60 bars, so an hour and a week read alike.
      state.throughputRows = () => {
        const points = state.metricsPoints || [];
        const size = Math.max(1, Math.ceil(points.length / 60));
        const rows = [];
        const long = state.range === "7d";
        const label = (ts) => (long ? new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" }) + " " : "") + clockLabel(ts);
        for (let end = points.length; end > 0; end -= size) {
          const part = points.slice(Math.max(0, end - size), end);
          const sum = (key) => part.reduce((n, point) => n + (point[key] || 0), 0);
          const jobs = sum("completed") + sum("failed");
          rows.unshift({
            label: size > 1 ? `${label(part[0].ts)} – ${clockLabel(part.at(-1).ts + 60000)}` : label(part[0].ts),
            tick: long ? new Date(part[0].ts).toLocaleDateString([], { month: "short", day: "numeric" }) : clockLabel(part[0].ts),
            values: { completed: sum("completed"), failed: sum("failed"), ms: jobs ? part.reduce((n, point) => n + (point.avgMs || 0) * ((point.completed || 0) + (point.failed || 0)), 0) / jobs : null },
          });
        }
        return rows;
      };
    };

function humanBytes(b) {
  if (b == null) return "—";
  var units = ["B","KB","MB","GB","TB"];
  var i = 0;
  var v = b;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return v.toFixed(i > 0 ? 1 : 0).replace(/\.0$/, "") + " " + units[i];
}
function humanDuration(seconds) {
  if (!seconds) return "—";
  var d = Math.floor(seconds / 86400);
  var h = Math.floor((seconds % 86400) / 3600);
  var m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return d + "d " + (h < 10 ? "0" : "") + h + "h";
  if (h > 0) return h + "h " + (m < 10 ? "0" : "") + m + "m";
  return m + "m";
}
function humanNum(n) {
  if (n == null) return "—";
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return String(n);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const clockLabel = (ts) => { const d = new Date(ts); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };

// Admin › Performance: request latency, processes and work stages.
export const performanceAdminController = function (state, http, location, interval) {
  state.watch("user.status", () => { if (state.user == null) location.url("/"); });
  if (state.user == null) { location.url("/"); return; }
  state.humanBytes = humanBytes;
  state.performance = null;
  state.performanceMinutes = 15;
  state.performanceError = null;
  // 18400 ms reads better as 18.4 s once a value passes one second.
  state.formatMs = function (ms) {
    if (ms == null) return "";
    return duration(ms);
  };
  state.latencyBound = function (row, field) {
    if (!row.count) return "No samples";
    return row[field] == null ? "> 60\u202Fs" : "\u2264 " + state.formatMs(row[field]);
  };
  state.firstByteBound = function (row) {
    return state.latencyBound({ count: row.firstByteCount, p95UpperMs: row.firstByteP95UpperMs }, "p95UpperMs");
  };
  state.sampleAge = function (sample) { return Math.max(0, Math.round((Date.now() - sample.sampledAt) / 1000)); };
  state.peakRss = function (sample) {
    return (state.performance.runtimeSeries || []).filter(function (point) { return point.instance === sample.instance; })
      .reduce(function (peak, point) { return Math.max(peak, point.rss); }, sample.memory.rss);
  };
  state.performanceWarning = function (sample) {
    return state.sampleAge(sample) > 45 || sample.droppedBatches || sample.droppedMetrics ||
      sample.sockets?.closeWait > 0 || sample.eventLoop?.p95Ms > 100 ||
      sample.memoryLimitBytes && sample.memory.rss > sample.memoryLimitBytes * 0.8;
  };
  let performanceLoading = false;
  state.loadPerformance = function () {
    var minutes = state.performanceMinutes;
    if (state.performance?.windowMinutes && state.performance.windowMinutes !== minutes) state.performance = null;
    if (performanceLoading) return;
    performanceLoading = true;
    http.get("/api/admin/performance", { params: { minutes: minutes } }).then(function (r) {
      if (minutes !== state.performanceMinutes) return;
      state.performance = r.data;
      state.performanceError = r.data.available ? null : "Performance monitoring is unavailable. Request history may be incomplete.";
    }, function () {
      if (minutes !== state.performanceMinutes) return;
      state.performanceError = "Could not refresh performance monitoring. Displayed samples may be stale.";
    }).finally(function () {
      performanceLoading = false;
      if (minutes !== state.performanceMinutes) state.loadPerformance();
    });
  };

  state.requestRows = () => (state.performance?.series || []).map((point) => ({
    label: clockLabel(point.minute), notes: [formatNumber(point.requests) + " requests"],
    values: { ok: Math.max(0, point.requests - (point.errors || 0) - (point.aborted || 0)), errors: point.errors || 0, aborted: point.aborted || 0,
      ms: point.requests ? point.sumMs / point.requests : null },
  }));
  state.loadPerformance();
  const stop = interval(state.loadPerformance, 30000);
  state.on("dispose", () => interval.cancel(stop));
};

// Admin › Cache: storage budgets, hit rates and cache events.
export const cacheAdminController = function (state, http, location, interval) {
  state.watch("user.status", () => { if (state.user == null) location.url("/"); });
  if (state.user == null) { location.url("/"); return; }
  state.humanBytes = humanBytes;
  state.cacheReport = null;
  state.cacheError = null;
  state.cacheMinutes = 60;
  state.cacheTraffic = "all";
  state.sampleAge = (sample) => Math.max(0, Math.round((Date.now() - sample.sampledAt) / 1000));
  let cacheLoading = false;
  state.loadCache = function () {
    if (cacheLoading) return;
    cacheLoading = true;
    var minutes = state.cacheMinutes;
    http.get("/api/admin/cache", { params: { minutes: minutes } }).then(function (r) {
      if (minutes !== state.cacheMinutes) return;
      state.cacheReport = r.data;
      state.cacheError = r.data.available ? null : (r.data.reason || "Cache monitoring is unavailable.");
    }, function () {
      state.cacheError = "Could not refresh cache monitoring. Displayed values may be stale.";
    }).finally(function () {
      cacheLoading = false;
      if (minutes !== state.cacheMinutes) state.loadCache();
    });
  };
  state.cacheRows = function () {
    return (state.cacheReport?.rows || []).filter(function (row) {
      return state.cacheTraffic === "all" || row.traffic === state.cacheTraffic;
    });
  };
  state.cacheRate = function (prefix, field) {
    var rows = state.cacheRows();
    var sum = function (name) { return rows.filter(function (r) { return r.name === name; }).reduce(function (n, r) { return n + r[field]; }, 0); };
    var hits = sum(prefix + "_hit"), misses = sum(prefix + "_miss");
    return hits + misses ? (100 * hits / (hits + misses)).toFixed(1) + "%" : "No samples";
  };
  state.cacheEventName = function (name) { return name.replaceAll("_", " "); };
  state.cacheP95 = function (row) {
    var count = 0, bounds = state.cacheReport?.latencyBucketsMs || [];
    if (!row.count) return "No samples";
    if (!row.ms) return "Not timed";
    for (var i = 0; i <= bounds.length; i++) {
      count += row["b" + i] || 0;
      if (count >= Math.ceil(row.count * 0.95)) return i < bounds.length ? "≤ " + duration(bounds[i]) : "> 10\u202Fs";
    }
    return "No samples";
  };
  state.loadCache();
  const stop = interval(state.loadCache, 30000);
  state.on("dispose", () => interval.cancel(stop));
};

export const overviewAdminController = function (state, http, location, interval) {
  // Performance and Cache used to be tabs here, addressed by a hash.
  const old = (window.location.hash || "").slice(1);
  if (["performance", "cache"].includes(old)) { location.replace("/admin/" + old); return; }
  state.watch("user.status", () => { if (state.user == null) location.url("/"); });
  if (state.user == null) { location.url("/"); return; }
  state.Math = Math;
  state.humanBytes = humanBytes;
  state.humanDuration = humanDuration;
  state.humanNum = humanNum;
  state.data = null;
  state.loading = true;
  state.error = null;
  state.errorStats = null;

  state.statusCount = (status) => (state.data?.repos?.statusBreakdown || []).find((row) => row._id === status)?.count || 0;
  // One group per status filter of the repository list, so the numbers match what its link shows.
  const STATUS_GROUPS = { preparing: ["preparing", "download"], expired: ["expired", "expiring"], removed: ["removed", "removing"] };
  state.statusTotal = (group) => (STATUS_GROUPS[group] || [group]).reduce((sum, status) => sum + state.statusCount(status), 0);
  // A zero count draws no segment; a tiny non-zero count still gets a visible sliver.
  state.barPct = (group) => {
    const total = state.data?.repos?.total, count = state.statusTotal(group);
    return total && count ? Math.max(0.4, (count / total) * 100) : 0;
  };

  // What an admin should look at first, each entry linking to the page that deals with it.
  state.attention = () => {
    const items = [], n = formatNumber, plural = (count, one, many) => count === 1 ? one : many;
    const errors = state.errorStats?.severity?.error || 0;
    if (errors) items.push({ value: n(errors), text: plural(errors, "server error in 24 h", "server errors in 24 h"), href: "/admin/errors", bad: true });
    const broken = state.data?.repos?.recentErrors24h || 0;
    if (broken) items.push({ value: n(broken), text: plural(broken, "repository failed in 24 h", "repositories failed in 24 h"), href: "/admin/repositories?status=error&sort=statusDate", bad: true });
    for (const [key, label] of [["download", "download"], ["remove", "removal"], ["cache", "cache cleanup"]]) {
      const failed = state.data?.queues?.[key]?.failed || 0;
      if (failed) items.push({ value: n(failed), text: `failed ${label} ${plural(failed, "job", "jobs")}`, href: `/admin/queues?queue=${key}&state=failed`, bad: true });
    }
    for (const [label, value] of [["CPU", state.data?.system?.cpuPercent], ["memory", state.data?.system?.memPercent], ["disk", state.data?.system?.diskPercent]])
      if (value > 90) items.push({ value: value + "%", text: `${label} used on the server`, href: "/admin/performance", bad: true });
    return items;
  };

  state.errorRows = () => (state.errorStats?.buckets || []).map((bucket) => ({
    label: `${clockLabel(bucket.hour - 3600000)}–${clockLabel(bucket.hour)}`, tick: clockLabel(bucket.hour - 3600000), values: { error: bucket.error || 0, warn: bucket.warn || 0 },
  }));

  function computeDailyHistory(history) {
    var rows = history || [];
    return rows.map(function (d, i) {
      var previous = rows[i - 1] || {};
      var row = Object.assign({}, d);
      row.dailyRepositories = i ? Math.max(0, (d.nbRepositories || 0) - (previous.nbRepositories || 0)) : 0;
      row.dailyUsers = i ? Math.max(0, (d.nbUsers || 0) - (previous.nbUsers || 0)) : 0;
      row.dailyPageViews = i ? Math.max(0, (d.nbPageViews || 0) - (previous.nbPageViews || 0)) : 0;
      return row;
    });
  }

  function todayDailyStats(history) {
    var latest = history && history.length ? history[history.length - 1] : {};
    return {
      repositories: latest.dailyRepositories || 0,
      users: latest.dailyUsers || 0,
      pageViews: latest.dailyPageViews || 0,
    };
  }

  // Always show a full 30-day axis; days before data exists are empty slots.
  function padHistory(rows, days) {
    if (!rows || !rows.length) return rows;
    var last = new Date(rows[rows.length - 1].date);
    if (isNaN(last)) return rows;
    var byDay = {};
    rows.forEach(function (r) { byDay[new Date(r.date).toISOString().slice(0, 10)] = r; });
    var out = [];
    for (var i = days - 1; i >= 0; i--) {
      var dt = new Date(last.getTime() - i * 86400000);
      var key = dt.toISOString().slice(0, 10);
      out.push(byDay[key] || { date: dt.toISOString(), _empty: true, dailyPageViews: 0, dailyRepositories: 0, dailyUsers: 0, nbUsers: 0 });
    }
    return out;
  }
  const historyLabel = (day) => { const date = new Date(day.date); return MONTHS[date.getUTCMonth()] + " " + date.getUTCDate(); };
  state.historyRows = (field) => (state.data?.history || []).map((day) => ({ label: historyLabel(day), values: { n: day[field] || 0 }, missing: !!day._empty }));
  state.historySum = (field) => (state.data?.history || []).reduce((sum, day) => sum + (day[field] || 0), 0);

  function load() {
    http.get("/api/admin/errors/stats").then((r) => { state.errorStats = r.data; }, () => { state.errorStats = null; });
    http.get("/api/admin/overview").then((r) => {
      const history = padHistory(computeDailyHistory(r.data.history), 30);
      state.data = { ...r.data, history, daily: { today: todayDailyStats(history) } };
      state.loading = false;
      state.error = null;
    }, (err) => {
      state.loading = false;
      state.error = (err.data && err.data.error) || "Failed to load overview";
    });
  }
  load();
  const stop = interval(load, 30000);
  state.on("dispose", () => interval.cancel(stop));
};

// Billing: subscriptions, sales and webhook health. Amounts arrive in minor units per currency
// (Stripe's unit_amount) and are never added across currencies.
const ZERO_DECIMAL = ["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"];
export const BILLING_FAMILIES = [
  { id: "subscription", label: "Subscriptions" },
  { id: "repository", label: "Repository add-ons" },
  { id: "conference", label: "Conferences" },
];
// Names from src/core/billing/config.ts, used until the summary (which carries them) arrives.
const BILLING_PLAN_NAMES = { author_monthly: "Author monthly", author_annual: "Author annual", author_pass: "Live updates", repo_extend: "Extended expiration",
  repo_never: "Never expire", repo_slot: "Extra repository", repo_pack: "Paper pack", conference_workshop: "Workshop", conference: "Conference", conference_large: "Large conference" };
export function moneyParts(amounts) {
  return Object.entries(amounts || {}).filter(([, v]) => v).sort((a, b) => b[1] - a[1]).map(([currency, minor]) => {
    const value = ZERO_DECIMAL.includes(currency) ? minor : minor / 100;
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase(), minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 2 }).format(value); }
    catch (e) { return value + " " + currency.toUpperCase(); }
  });
}
export const billingAdminController = function (state, http, location) {
      const timers = createTimers();
      state.Math = Math;
      state.watch("user.status", () => { if (state.user == null) location.url("/"); });
      if (state.user == null) { location.url("/"); return; }

      state.families = BILLING_FAMILIES;
      state.periods = [{ id: "7d", label: "7 days" }, { id: "30d", label: "30 days" }, { id: "90d", label: "90 days" }, { id: "12m", label: "12 months" }, { id: "all", label: "All time" }];
      const savedPeriod = (() => { try { return localStorage.getItem("admin.billing.period"); } catch (e) { return null; } })();
      state.period = state.periods.some((p) => p.id === savedPeriod) ? savedPeriod : "30d";
      state.summary = null;
      state.summaryError = null;
      state.summaryLoading = true;

      state.periodLabel = () => (state.periods.find((p) => p.id === state.period) || {}).label || "";
      // "in 30 days" reads wrong for All time.
      state.periodPhrase = () => state.period === "all" ? "all time" : "last " + state.periodLabel();
      state.money = (amounts) => moneyParts(amounts);
      state.moneyText = (amounts, empty = "—") => moneyParts(amounts).join(" · ") || empty;
      state.revenueOn = () => !!state.summary?.revenue?.available;
      state.planName = (id) => ((state.summary?.plans || []).find((p) => p.planId === id) || {}).name || BILLING_PLAN_NAMES[id] || id;

      state.bucketTotal = (d) => d ? d.subscription + d.repository + d.conference : 0;
      state.familyTotal = (family) => (state.summary?.series || []).reduce((n, d) => n + d[family], 0);
      const addMoney = (into, amounts) => { for (const [c, v] of Object.entries(amounts || {})) into[c] = (into[c] || 0) + v; return into; };
      state.familyRevenue = (family) => (state.summary?.series || []).reduce((m, d) => addMoney(m, d.revenue?.[family]), {});
      state.seriesMissing = () => (state.summary?.series || []).reduce((n, d) => n + (d.missing || 0), 0);
      // "17 · €85", or just the count when revenue is unavailable or incomplete.
      state.legendText = (family) => {
        const count = formatNumber(state.familyTotal(family));
        if (!state.revenueOn() || state.seriesMissing()) return count;
        const money = moneyParts(state.familyRevenue(family));
        return money.length ? count + " · " + money.join(" · ") : count;
      };
      state.bucketLabel = (d) => {
        if (!d) return "";
        const date = new Date(d.date);
        const opts = { timeZone: "UTC", day: "numeric", month: "short" };
        if (state.summary?.bucket === "month") return date.toLocaleDateString(undefined, { timeZone: "UTC", month: "short", year: "numeric" });
        if (state.period === "12m" || state.period === "all" || date.getUTCFullYear() !== new Date().getUTCFullYear()) opts.year = "numeric";
        return (state.summary?.bucket === "week" ? "Week of " : "") + date.toLocaleDateString(undefined, opts);
      };
      // Chart rows: sales per family, the tooltip adding their list-price revenue and the bucket total.
      state.salesRows = () => (state.summary?.series || []).map((d) => {
        const revenue = state.revenueOn(), total = state.bucketTotal(d);
        const sum = BILLING_FAMILIES.reduce((m, f) => addMoney(m, d.revenue?.[f.id]), {});
        return {
          label: state.bucketLabel(d), tick: state.bucketLabel(d).replace(/^Week of /, ""),
          values: Object.fromEntries(BILLING_FAMILIES.map((f) => [f.id, d[f.id] || 0])),
          tips: Object.fromEntries(BILLING_FAMILIES.map((f) => [f.id, [formatNumber(d[f.id] || 0), ...(revenue && d[f.id] ? moneyParts(d.revenue?.[f.id]) : [])].join(" · ")])),
          notes: !total ? [] : !revenue ? ["Revenue unavailable"] : [
            ...(moneyParts(sum).length ? ["Total " + moneyParts(sum).join(" · ")] : []),
            ...(d.missing ? [d.missing + (d.missing === 1 ? " sale" : " sales") + " without a known price"] : []),
          ],
        };
      });
      state.salesSeries = () => BILLING_FAMILIES.map((f, i) => ({ key: f.id, label: f.label, tone: i + 1, note: state.legendText(f.id) }));
      state.bucketName = () => ({ day: "day", week: "week", month: "month" })[state.summary?.bucket] || "day";
      state.seriesSales = () => (state.summary?.series || []).reduce((n, d) => n + state.bucketTotal(d), 0);

      state.plansWithActivity = () => (state.summary?.plans || []).filter((p) => p.active || p.allTimeSales || p.sales);
      state.familyLabel = (family) => (BILLING_FAMILIES.find((f) => f.id === family) || {}).label || "";
      state.familyPlans = (family) => (state.summary?.plans || []).filter((p) => p.family === family);
      state.familySum = (family, key) => state.familyPlans(family).reduce((n, p) => n + (p[key] || 0), 0);
      state.familyMoney = (family, key, completeKey) => {
        if (!state.revenueOn()) return "—";
        const plans = state.familyPlans(family);
        if (plans.some((p) => p[completeKey] === false)) return "Incomplete";
        return state.moneyText(plans.reduce((m, p) => addMoney(m, p[key]), {}));
      };
      state.planTotals = () => {
        const sum = (key) => (state.summary?.plans || []).reduce((n, p) => n + (p[key] || 0), 0);
        return { active: sum("active"), sales: sum("sales"), allTimeSales: sum("allTimeSales") };
      };

      state.webhookState = () => {
        const w = state.summary?.webhooks;
        if (!w) return "ok";
        if (w.failed || w.reconciliationFailed) return "bad";
        if (w.oldestPendingSeconds > 900 || w.unreviewedRevocations) return "warn";
        return "ok";
      };
      state.age = (seconds) => seconds ? duration(seconds * 1000) : "—";

      let summaryRequest = 0;
      state.loadSummary = () => {
        const request = ++summaryRequest;
        state.summaryLoading = true;
        state.summaryError = null;
        http.get("/api/admin/billing/summary", { params: { period: state.period } }).then((res) => {
          if (request !== summaryRequest) return;
          state.summaryLoading = false;
          const data = res.data;
          if (!data || !data.subscriptions || !data.sales || !Array.isArray(data.plans)) { state.summaryError = "The billing summary had an unexpected format."; return; }
          state.summary = data;
        }, (err) => {
          if (request !== summaryRequest) return;
          state.summaryLoading = false;
          state.summaryError = (err && err.data && err.data.error) || "Could not load billing figures.";
        });
      };
      state.setPeriod = (id) => {
        if (state.period === id) return;
        state.period = id;
        try { localStorage.setItem("admin.billing.period", id); } catch (e) { /* private mode */ }
        state.loadSummary();
      };

      // -------- grant list --------
      state.grants = [];
      state.total = -1;
      state.totalPage = 0;
      state.stateCounts = {};
      state.statuses = [];
      state.grantsError = null;
      state.filtersOpen = false;
      state.query = { page: 1, limit: 25, search: "", plan: "", status: "", state: "", period: "", sort: "purchasedAt", direction: "desc" };
      const urlParams = location.search();
      if (urlParams.search) state.query.search = urlParams.search;
      state.stateView = () => state.query.state || "all";
      state.setStateView = (view) => { state.query.state = view === "all" ? "" : view; state.query.page = 1; };
      state.stateCount = (view) => view === "all"
        ? ["active", "expired", "revoked"].reduce((n, k) => n + (state.stateCounts[k] || 0), 0)
        : state.stateCounts[view] || 0;
      state.sortBy = (field) => {
        if (state.query.sort === field) state.query.direction = state.query.direction === "asc" ? "desc" : "asc";
        else { state.query.sort = field; state.query.direction = "desc"; }
        state.query.page = 1;
      };
      state.sortIcon = (field) => state.query.sort === field ? (state.query.direction === "asc" ? "fa-arrow-up" : "fa-arrow-down") : "";
      state.chips = [];
      const recomputeChips = () => {
        const out = [];
        if (state.query.plan) out.push({ key: "plan", label: "Plan", value: state.planName(state.query.plan) });
        if (state.query.status) out.push({ key: "status", label: "Stripe status", value: state.query.status.replace(/_/g, " ") });
        if (state.query.period) out.push({ key: "period", label: "Started", value: "last " + ((state.periods.find((p) => p.id === state.query.period) || {}).label || state.query.period) });
        state.chips = out;
      };
      state.clearFilter = (key) => { state.query[key] = ""; state.query.page = 1; };
      state.filterPlan = (planId) => {
        Object.assign(state.query, { plan: planId, page: 1 });
        const list = document.getElementById("bl-grants");
        if (list && list.scrollIntoView) list.scrollIntoView({ behavior: "smooth", block: "start" });
      };
      state.clearFilters = () => Object.assign(state.query, { search: "", plan: "", status: "", state: "", period: "", page: 1 });
      state.hasFilters = () => !!(state.query.search || state.query.plan || state.query.status || state.query.state || state.query.period);
      state.filterCount = () => ["plan", "status", "period"].filter((k) => state.query[k]).length;
      // A sale's list price: "€5 / month" for a subscription, once for a pack.
      state.amountText = (g) => {
        if (!g.amount) return "—";
        const money = moneyParts({ [g.amount.currency]: g.amount.value })[0] || "—";
        if (!g.amount.interval) return money;
        const every = g.amount.intervalCount > 1 ? g.amount.intervalCount + " " + g.amount.interval + "s" : g.amount.interval;
        return money + " / " + every;
      };
      state.amountTitle = (g) => g.amount ? "Stripe list price" + (g.pack ? " of the whole pack" : "") : ({
        stripe_not_configured: "Revenue unavailable: Stripe is not configured on this server.",
        unresolved: "Revenue unavailable: this Stripe price could not be looked up.",
        unrecorded: "Revenue unavailable: no sale price was recorded for this subscription.",
      })[g.amountMissing] || "Revenue unavailable.";
      // "Renews / ends" as one line, with at most one quiet second line.
      state.endText = (g) => {
        if (g.never) return "Never ends";
        if (!g.until) return "—";
        const date = formatDate(g.until);
        if (g.state !== "active") return (new Date(g.until) < new Date() ? "Ended " : "Ends ") + date;
        if (g.subscription) return (g.cancelAtPeriodEnd ? "Ends " : "Renews ") + date;
        return "Until " + date;
      };
      // The part of a pack that runs out first, while the repository itself never ends.
      state.packNote = (g) => {
        const updates = (g.parts || []).find((p) => p.planId === "author_pass");
        if (!g.pack || !updates || !updates.until) return "";
        return (new Date(updates.until) < new Date() ? "Updates ended " : "Updates until ") + formatDate(updates.until);
      };
      // Short names keep the pack row within the table; the title has the full ones.
      const PACK_PART_SHORT = { repo_slot: "repository", author_pass: "updates", repo_extend: "+1 year" };
      state.packParts = (g) => (g.parts || []).map((p) => PACK_PART_SHORT[p.planId] || state.planName(p.planId)).join(", ").replace(/^./, (c) => c.toUpperCase());
      state.packPartsTitle = (g) => "Paper pack: " + (g.parts || []).map((p) => state.planName(p.planId)).join(", ");
      state.statusText = (g) => (g.status || "unknown").replace(/_/g, " ");
      state.revocationText = (reason) => reason === "dispute" ? "Disputed" : reason === "full_refund" ? "Refunded" : "Revoked";
      state.scopeHref = (scope) => scope?.kind === "repo" ? adminTo.repo(scope.id)
        : scope?.kind === "conference" ? "/conference/" + encodeURIComponent(scope.id) : null;

      let grantsRequest = 0;
      function getGrants() {
        const request = ++grantsRequest;
        state.grantsError = null;
        const params = Object.fromEntries(Object.entries(state.query).filter(([, v]) => v !== "" && v != null));
        http.get("/api/admin/billing/grants", { params }).then((res) => {
          if (request !== grantsRequest) return;
          state.total = res.data?.total ?? 0;
          state.totalPage = Math.ceil(state.total / state.query.limit);
          state.grants = res.data?.results || [];
          state.stateCounts = res.data.stateCounts || {};
          state.statuses = res.data.statuses || [];
        }, (err) => {
          if (request !== grantsRequest) return;
          state.grantsError = (err && err.data && err.data.error) || "Could not load subscriptions and purchases.";
        });
      }
      state.reloadGrants = getGrants;

      state.loadSummary();
      getGrants();
      recomputeChips();
      let timeClear = null;
      let lastFilters = JSON.stringify({ ...state.query, page: 0 });
      state.watch("query", () => {
        // A filter change returns to page 1 before fetching.
        const filters = JSON.stringify({ ...state.query, page: 0 });
        if (filters !== lastFilters && state.query.page !== 1) { lastFilters = filters; state.query.page = 1; return; }
        lastFilters = filters;
        timers.timeout.cancel(timeClear);
        timeClear = timers.timeout(getGrants, 300);
        recomputeChips();
      }, true);
    };

export const emailsAdminController = function (state, http, location) {
  if (state.user == null) { location.url("/"); return; }
  state.Math = Math;
  const browser = typeof window !== "undefined" ? window : null;
  const query = browser ? new URLSearchParams(browser.location.search) : null;
  const periods = ["7d", "30d", "90d", "all"];
  const statuses = ["accepted", "rejected", "unknown", "sending"];
  state.emailRows = [];
  state.emailState = statuses.includes(query?.get("state")) ? query.get("state") : "";
  state.emailKind = ["repository-expiration", "owner-access", "billing-overdue"].includes(query?.get("kind")) ? query.get("kind") : "";
  state.emailPeriod = periods.includes(query?.get("period")) ? query.get("period") : "7d";
  state.emailSearch = query?.get("search") || "";
  let appliedSearch = state.emailSearch.trim();
  state.emailLoading = false;
  state.emailError = "";
  state.emailAnnouncement = "";
  state.emailNextCursor = null;
  state.emailSummary = null;
  state.emailSummaryError = "";
  state.emailSummaryLoading = false;
  state.emailUpdated = null;
  state.emailPage = 1;
  state.selectedEmailId = null;
  state.emailCopyMessage = "";
  state.emailCopiedValue = null;
  state.emailTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  state.emailStatusLabel = (value) => ({ sending: "Pending", accepted: "Accepted", rejected: "Rejected", unknown: "Unknown" }[value] || value);
  state.emailKindLabel = (value) => ({ "repository-expiration": "Repository expiration", "owner-access": "GitHub access", "billing-overdue": "Overdue payment" }[value] || value);
  state.emailTime = (value) => value ? new Date(value).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" }) : "Not recorded";
  state.emailShortTime = (value) => {
    if (!value) return "Not recorded";
    const date = new Date(value);
    return date.toLocaleString(undefined, { ...(state.emailPeriod === "all" || date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}), month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  };
  state.emailExplanation = (row) => {
    if (row.state === "accepted") return "The provider accepted this request. Inbox delivery is not confirmed.";
    if (row.state === "sending") return "The attempt was recorded, but no final outcome has been recorded. Check the provider before sending again.";
    if (row.state === "unknown") return "The provider outcome could not be confirmed. Check the provider before sending again to avoid duplicates.";
    const reasons = { 400: "The provider rejected the request as invalid.", 401: "The provider rejected authentication.", 403: "The provider denied this request.", 404: "The provider could not find the requested endpoint or resource.", 422: "The provider could not process the request.", 429: "The provider rejected the request because of rate limiting." };
    return reasons[row.httpStatus] || (row.httpStatus >= 500 ? "The provider reported a server error." : "The provider rejected this request.");
  };
  state.toggleEmail = (row) => { state.selectedEmailId = state.selectedEmailId === row._id ? null : row._id; state.emailCopyMessage = ""; state.emailCopiedValue = null; };
  let disposed = false, generation = 0, summaryGeneration = 0, lastFilters = "", lastSummaryFilters = "", failedMore = false, pendingPage = null;
  state.copyEmail = async (value) => {
    state.emailCopiedValue = null;
    try {
      if (!browser?.navigator?.clipboard) throw new Error("Clipboard unavailable");
      await browser.navigator.clipboard.writeText(String(value));
      if (!disposed) { state.emailCopyMessage = "Copied."; state.emailCopiedValue = String(value); }
    } catch { if (!disposed) state.emailCopyMessage = "Could not copy. Select and copy the text manually."; }
  };
  const params = () => ({ period: state.emailPeriod, search: appliedSearch || undefined, kind: state.emailKind || undefined });
  const persist = () => {
    if (!browser) return;
    try {
      const url = new URL(browser.location.href);
      for (const [key, value] of Object.entries({ ...params(), state: state.emailState })) {
        if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
      }
      browser.history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch { /* History may be unavailable in embedded browsers. */ }
  };
  state.hasEmailFilters = () => !!(state.emailState || state.emailKind || appliedSearch || state.emailPeriod !== "7d");
  state.emailVisibleRows = () => state.emailRows.slice((state.emailPage - 1) * 25, state.emailPage * 25);
  state.emailTotal = () => state.emailSummary ? (state.emailState ? state.emailSummary.counts[state.emailState] : state.emailSummary.total) : null;
  state.emailPageCount = () => state.emailTotal() == null ? null : Math.max(1, Math.ceil(state.emailTotal() / 25));
  state.emailDayTotal = (day) => statuses.reduce((sum, key) => sum + (Number(day[key]) || 0), 0);
  state.emailChartTotal = () => (state.emailSummary?.series || []).reduce((total, day) => total + state.emailDayTotal(day), 0);
  state.emailRowsPerDay = () => (state.emailSummary?.series || []).map((day) => ({ label: state.emailDayLabel(day), values: { accepted: day.accepted, rejected: day.rejected, open: (day.unknown || 0) + (day.sending || 0) } }));
  state.emailDayLabel = (day) => {
    const value = typeof day === "string" ? day : day?.date;
    if (!value) return "";
    const date = new Date(value + "T12:00:00Z");
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  };
  const changePage = (page) => {
    state.emailPage = page; state.selectedEmailId = null; pendingPage = null;
    const start = (page - 1) * 25 + 1, end = Math.min(page * 25, state.emailRows.length);
    state.emailAnnouncement = `Page ${page}. Showing attempts ${start} to ${end}.`;
    const heading = browser?.document?.querySelector("#email-history-title");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start", behavior: "auto" });
    }
  };
  state.loadEmailSummary = async () => {
    const filter = JSON.stringify(params());
    if (filter !== lastSummaryFilters) state.emailSummary = null;
    lastSummaryFilters = filter;
    const current = ++summaryGeneration;
    state.emailSummaryLoading = true; state.emailSummaryError = "";
    try {
      const response = await http.get("/api/admin/emails/summary", { params: params() });
      if (current === summaryGeneration) state.emailSummary = response.data;
    } catch {
      if (current === summaryGeneration) state.emailSummaryError = state.emailSummary ? "Could not refresh the summary. Previously loaded totals are still shown." : "Email summary is unavailable.";
    } finally { if (current === summaryGeneration) state.emailSummaryLoading = false; }
  };
  state.retryEmails = () => state.loadEmails(failedMore);
  state.loadEmails = async (more = false) => {
    const filters = JSON.stringify([state.emailState, state.emailKind, state.emailPeriod, appliedSearch]);
    const changed = filters !== lastFilters;
    lastFilters = filters;
    if (changed) more = false;
    if (more && (state.emailLoading || !state.emailNextCursor)) return;
    const current = ++generation;
    state.emailLoading = true; state.emailError = "";
    state.emailAnnouncement = more ? "Loading older emails." : "Loading email history.";
    if (changed) { state.emailRows = []; state.emailNextCursor = null; state.emailPage = 1; state.selectedEmailId = null; pendingPage = null; }
    if (!more) pendingPage = null;
    persist();
    try {
      const response = await http.get("/api/admin/emails", { params: { ...params(), state: state.emailState || undefined, before: more ? state.emailNextCursor : undefined } });
      if (current !== generation) return;
      state.emailRows = more ? state.emailRows.concat(response.data.entries) : response.data.entries;
      state.emailNextCursor = response.data.nextCursor;
      if (!more) state.emailPage = 1;
      state.emailUpdated = new Date().toISOString();
      state.emailAnnouncement = `Email history loaded. ${state.emailRows.length} attempts loaded.`;
      if (more && pendingPage && state.emailRows.length > (pendingPage - 1) * 25) changePage(pendingPage);
      return true;
    } catch {
      if (current === generation) {
        failedMore = more;
        state.emailError = more ? "Could not load older emails. Your loaded history is still shown."
          : state.emailRows.length ? "Could not refresh email history. Previously loaded results are still shown." : "Could not load email history.";
        state.emailAnnouncement = "";
      }
    } finally { if (current === generation) state.emailLoading = false; }
  };
  state.emailPreviousPage = () => { if (!state.emailLoading && state.emailPage > 1) changePage(state.emailPage - 1); };
  state.emailNextPage = async () => {
    if (state.emailLoading) return;
    const target = state.emailPage + 1;
    const filter = lastFilters;
    if (state.emailRows.length <= (target - 1) * 25 && state.emailNextCursor) {
      pendingPage = target;
      await state.loadEmails(true);
    }
    if (!disposed && filter === lastFilters && state.emailPage !== target && state.emailRows.length > (target - 1) * 25) changePage(target);
  };
  state.refreshEmails = () => Promise.all([state.loadEmails(), state.loadEmailSummary()]);
  state.applyEmailFilters = () => { appliedSearch = state.emailSearch.trim(); return state.refreshEmails(); };
  state.setEmailStatus = (value) => { state.emailState = statuses.includes(value) ? value : ""; return state.loadEmails(); };
  state.clearEmailFilters = () => { state.emailState = ""; state.emailKind = ""; state.emailSearch = ""; state.emailPeriod = "7d"; return state.applyEmailFilters(); };
  state.on("dispose", () => { disposed = true; generation++; summaryGeneration++; });
  state.refreshEmails();
};
