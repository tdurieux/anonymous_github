import { RepositoryStatus } from "../../core/types";
import { investigateLogs, issueRecords, logOptions, safeRedisLog } from "../admin-log-investigation";
import { applyIssueStates, buildIssues, filterRows, issueOptions, IssueQuery, IssueStateDoc, issueStateBody, ISSUE_FINGERPRINT, Row } from "../admin-error-issues";
import AdminIssueStateModel from "../../core/model/adminIssueStates/adminIssueStates.model";
import adminLogsRouter from "./admin-logs";
import { jobTrace } from "../../core/log-context";
import { cacheMetricsReport } from "../../core/cache-observability";
import { sharedBlobCache, resultBlobCache } from "../../core/blob-cache";
import { AsyncCache } from "../../core/async-cache";
import * as os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { Queue, JobType } from "bullmq";
import * as express from "express";
import AnonymousError from "../../core/AnonymousError";
import AnonymizedRepositoryModel from "../../core/model/anonymizedRepositories/anonymizedRepositories.model";
import { REPOSITORY_ID_COLLATION } from "../../core/repository-id";
import ConferenceModel from "../../core/model/conference/conferences.model";
import { conferencePrice } from "../../core/Conference";
import UserModel from "../../core/model/users/users.model";
import { addRemovalJob, cacheQueue, downloadQueue, removeQueue, WORKER_CONCURRENCY } from "../../queue";
import { queryMetrics } from "../../queue/queueMetrics";
import {
  getCurrentStats,
  HomeStatsHistoryRow,
  mergeCurrentStatsIntoHistory,
} from "../dailyStatsSnapshot";
import User from "../../core/User";
import { ensureAuthenticated } from "./connection";
import { handleError, getUser, isOwnerOrAdmin, getRepo } from "./route-utils";
import adminTokensRouter from "./admin-tokens";
import adminBillingRouter from "./admin-billing";
import adminEmailsRouter from "./admin-emails";
import { octokit, getToken } from "../../core/GitHubUtils";
import {
  createLogger,
  serializeError,
  ERROR_LOG_KEY,
  ERROR_LOG_MAX,
  ERROR_LOG_HOURLY_PREFIX,
  ERROR_LOG_DROPPED_KEY,
  getInProcessDropped,
} from "../../core/logger";
import { createRedisClient, RedisClient } from "../../core/redis-client";
import config from "../../config";
import { performanceReport } from "../../core/performance-monitoring";

const logger = createLogger("admin");
const execFileAsync = promisify(execFile);
const diskUsageCache = new AsyncCache<string>(30000, 1);

let errorLogClient: RedisClient | null = null;
let errorLogConnecting: Promise<RedisClient | null> | null = null;
// Each admitted operation queues at most 51 commands (49 stats reads + MULTI/EXEC).
// Keep headroom above 4 * 51, and reject excess work before touching the client.
const ERROR_LOG_CONCURRENCY = 4;
let errorLogActive = 0;

let errorStatsCache: { data: unknown; ts: number } | null = null;
const ERROR_STATS_CACHE_TTL = 30_000;
async function getErrorLogClient(): Promise<RedisClient | null> {
  if (errorLogClient?.isReady) return errorLogClient;
  if (errorLogConnecting) return errorLogConnecting;
  errorLogConnecting = (async () => {
    const client = createRedisClient({
      socket: {
        host: config.REDIS_HOSTNAME,
        port: config.REDIS_PORT,
        connectTimeout: 1500,
        reconnectStrategy: false,
      },
      disableOfflineQueue: true,
      commandsQueueMaxLength: 256,
    }) as RedisClient;
    client.on("error", () => undefined);
    try {
      await client.connect();
      errorLogClient = client;
      return client;
    } catch (err) {
      if (client.isOpen) client.destroy();
      logger.error("error log redis connect failed", serializeError(err));
      return null;
    }
  })();
  try { return await errorLogConnecting; }
  finally { errorLogConnecting = null; }
}

const router = express.Router();

// user needs to be connected for all user API
router.use(ensureAuthenticated);
router.use(
  async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    try {
      const user = await getUser(req);
      // only admins are allowed here
      isOwnerOrAdmin([], user);
      next();
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

// These routes inherit both authentication and admin authorization above.
for (const [path, correlation] of [["/errors/investigation", false], ["/errors/correlation", true]] as const) {
  router.get(path, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let options;
    try { options = logOptions(req.query as Record<string, unknown>, correlation); }
    catch { return res.status(400).json({ error: "invalid_request" }); }
    return res.json(await investigateLogs(options, correlation));
  });
}

// Repository owners and user names for the issue pages. Bounded, and skipped
// when the database is not connected so the error page never waits on it.
async function issueNames(repoIds: string[], userIds: string[]) {
  const repos: Record<string, { ownerId?: string; owner?: string; source?: string; status?: string }> = {};
  const users: Record<string, string> = {};
  if (AnonymizedRepositoryModel.db.readyState !== 1 || (!repoIds.length && !userIds.length)) return { repos, users };
  try {
    const found = repoIds.length ? await AnonymizedRepositoryModel.find({ repoId: { $in: repoIds.slice(0, 100) } }, { repoId: 1, owner: 1, status: 1, "source.repositoryName": 1 })
      // The repoId index is case-insensitive; without its collation this scanned all repositories.
      .collation(REPOSITORY_ID_COLLATION).lean().maxTimeMS(2000) : [];
    const owners = [...new Set([...found.map(repo => String(repo.owner || "")).filter(id => /^[a-f0-9]{24}$/.test(id)), ...userIds.slice(0, 100)])];
    const named = owners.length ? await UserModel.find({ _id: { $in: owners } }, { username: 1 }).lean().maxTimeMS(2000) : [];
    for (const user of named) users[String(user._id)] = String(user.username);
    for (const repo of found) {
      const ownerId = repo.owner ? String(repo.owner) : undefined;
      repos[repo.repoId] = { ownerId, owner: ownerId ? users[ownerId] : undefined, source: (repo.source as { repositoryName?: string } | undefined)?.repositoryName, status: repo.status };
    }
  } catch { /* Names are a convenience; IDs stay usable without them. */ }
  return { repos, users };
}
async function historyRows(query: IssueQuery) {
  if (errorLogActive >= ERROR_LOG_CONCURRENCY) return { state: "busy", rows: [] as Row[] };
  errorLogActive++;
  try {
    const client = await getErrorLogClient();
    if (!client) return { state: "unavailable", rows: [] as Row[] };
    const raw = await client.lRange(ERROR_LOG_KEY, 0, ERROR_LOG_MAX - 1);
    const rows = raw.flatMap(text => { try { const row = safeRedisLog(JSON.parse(text))?.raw?.[0]; return row ? [row as Row] : []; } catch { return []; } });
    return { state: "ready", rows: filterRows(rows, query) };
  } catch { return { state: "unavailable", rows: [] as Row[] }; }
  finally { errorLogActive--; }
}
// One list of issues: central logs when they answer, the Redis history otherwise.
router.get("/errors/issues", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  let query: IssueQuery;
  try { query = issueOptions(req.query as Record<string, unknown>); }
  catch { return res.status(400).json({ error: "invalid_request" }); }
  const central = query.source === "history" ? null : await issueRecords(query);
  const useCentral = central && ["ready", "partial", "empty"].includes(central.state);
  const history = useCentral ? null : await historyRows(query);
  const rows = useCentral ? central.records as Row[] : history!.rows;
  const built = buildIssues(rows, { start: query.start, end: query.end, external: useCentral ? central.external as Row[] : [], deployments: useCentral ? central.deployments as Row[] : [] });
  if (useCentral && central.noise) built.excluded = central.noise;
  const names = await issueNames([...new Set(built.issues.flatMap(issue => issue.repos.map(repo => repo.id)))], [...new Set(built.issues.flatMap(issue => issue.users.map(user => user.id)))]);
  const states = await issueStates(built.issues.map(issue => issue.id));
  const merged = applyIssueStates(built.issues, states.docs, query, useCentral && "seenBefore" in central ? central.seenBefore as string[] | null : null);
  res.json({
    source: useCentral ? "central" : "history", state: useCentral ? central.state : history!.state,
    centralState: central?.state || "skipped", grafanaUrl: central?.grafanaUrl || null,
    window: query.window, start: query.start, end: query.end, filters: { service: query.service, repoId: query.repoId, userId: query.userId },
    captured: rows.length, faultLimitReached: Boolean(useCentral && "faultLimitReached" in central && central.faultLimitReached), redisCollecting: process.env.LOG_REDIS_MIRROR !== "off", ...built,
    issues: merged.issues, stateCounts: merged.stateCounts, statesAvailable: states.available, names,
  });
});

// Workflow states of the issues above. Bounded and skipped when the database is down:
// the list still renders, every issue "For review".
async function issueStates(ids: string[]) {
  if (AdminIssueStateModel.db.readyState !== 1) return { available: false, docs: [] as IssueStateDoc[] };
  try {
    const docs = ids.length ? await AdminIssueStateModel.find({ fingerprint: { $in: ids.slice(0, 2000) } }).lean().maxTimeMS(2000) : [];
    return { available: true, docs: docs as unknown as IssueStateDoc[] };
  } catch { return { available: false, docs: [] as IssueStateDoc[] }; }
}
async function writeIssueStates(fingerprints: string[], body: ReturnType<typeof issueStateBody>, by: string) {
  if (body.status === "open") { await AdminIssueStateModel.deleteMany({ fingerprint: { $in: fingerprints } }).maxTimeMS(5000); return null; }
  const statusAt = new Date();
  await AdminIssueStateModel.bulkWrite(fingerprints.map(fingerprint => ({ updateOne: { filter: { fingerprint }, upsert: true, update: { $set: {
    status: body.status, statusAt, by,
    resolvedRelease: body.status === "resolved" ? body.release : null,
    countAtIgnore: body.status === "ignored" ? (body.counts[fingerprint] ?? body.count ?? 0) : null,
    windowAtIgnore: body.status === "ignored" ? body.windowMinutes : null,
  } } } })), { ordered: false });
  return statusAt.toISOString();
}
async function setIssueState(req: express.Request, res: express.Response, bulk: boolean) {
  res.setHeader("Cache-Control", "no-store");
  let body: ReturnType<typeof issueStateBody>;
  try {
    body = issueStateBody(req.body, bulk);
    if (!bulk) { const id = String(req.params.fingerprint); if (!ISSUE_FINGERPRINT.test(id)) throw new Error("invalid"); body.fingerprints = [id]; }
  } catch { return res.status(400).json({ error: "invalid_request" }); }
  if (AdminIssueStateModel.db.readyState !== 1) return res.status(503).json({ error: "unavailable" });
  try {
    const user = await getUser(req);
    const statusAt = await writeIssueStates(body.fingerprints, body, String(user.model?.id || user.id || ""));
    return res.json({ status: body.status, fingerprints: body.fingerprints, statusAt });
  } catch (error) { return handleError(error, res, req); }
}
router.put("/errors/issues/:fingerprint/state", express.json({ limit: "16kb" }), (req, res) => setIssueState(req, res, false));
router.post("/errors/issues/state", express.json({ limit: "16kb" }), (req, res) => setIssueState(req, res, true));

// Admin › Logs: bounded LogsQL search over central logs.
router.use("/logs", adminLogsRouter);

router.use("/tokens", adminTokensRouter);
router.use("/billing", adminBillingRouter);
router.use("/emails", adminEmailsRouter);

router.get("/performance", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try { res.json(await performanceReport(Number(req.query.minutes))); }
  catch { res.json({ available: false, instances: [], routes: [], stages: [] }); }
});

router.get("/cache", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json({ ...cacheMetricsReport(Number(req.query.minutes)), enabled: config.SHARED_CACHE_ENABLED,
      filesystemSupported: config.STORAGE === "filesystem", source: sharedBlobCache()?.stats() || null,
      results: resultBlobCache()?.stats() || null });
  } catch { res.json({ available: false, reason: "The cache index is unavailable", rows: [] }); }
});

function dashboardCache(
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  res.set("Cache-Control", "private, max-age=10, must-revalidate");
  next();
}

const QUEUE_STATES = [
  "waiting",
  "active",
  "completed",
  "failed",
  "delayed",
] as JobType[];

function pickQueue(name: string): Queue | null {
  if (name === "download") return downloadQueue;
  if (name === "cache") return cacheQueue;
  if (name === "remove") return removeQueue;
  return null;
}

/** IDs of repositories whose repoId or source owner/name equals the search, through their indexes. */
/**
 * Admins often paste a link instead of an ID: an anonymized URL
 * (`https://host/r/<id>/path`, `r/<id>/`) or a GitHub one
 * (`https://github.com/owner/repo/tree/main`). Reduce those to the repository
 * ID or owner/name so the search can use the indexes.
 */
export function repositorySearchTerm(search: string): string {
  let term = search.trim();
  const url = /^(?:https?:\/\/)?([^/\s]+\.[^/\s]+)(\/.*)?$/i.exec(term);
  const host = url && /\//.test(term) ? url[1].toLowerCase() : "";
  if (host) term = url![2] || "";
  const parts = term.split("/").filter(Boolean);
  if (/^(?:r|w|repository)$/i.test(parts[0] || "") && parts[1]) return parts[1];
  if (host === "github.com" || host === "www.github.com") return parts.slice(0, 2).join("/").replace(/\.git$/i, "");
  return host ? search.trim() : parts.join("/") || search.trim();
}

export async function exactRepositoryMatches(search: string) {
  const term = repositorySearchTerm(search);
  if (!/^[A-Za-z0-9_.-]{1,200}(?:\/[A-Za-z0-9_.-]{1,200})?$/.test(term)) return [];
  const [byId, bySource] = await Promise.all([
    term.includes("/") ? [] : AnonymizedRepositoryModel.find({ repoId: term }, { _id: 1 })
      .collation(REPOSITORY_ID_COLLATION).limit(1).lean().maxTimeMS(2000),
    AnonymizedRepositoryModel.find({ "source.repositoryName": term }, { _id: 1 }).limit(1000).lean().maxTimeMS(2000),
  ]);
  return [...byId, ...bySource].map(repo => repo._id);
}

// Repository counts by status sum a field over every repository (300k docs,
// ~0.4 s). Admin pages poll them; a minute-old breakdown is fine.
const statusBreakdownCache = new AsyncCache<{ _id: string; count: number; storage: number }[]>(60_000, 1);
const cachedStatusBreakdown = () => statusBreakdownCache.get("all", () => AnonymizedRepositoryModel.aggregate([
  { $group: { _id: "$status", count: { $sum: 1 }, storage: { $sum: "$size.storage" } } },
]));

function escapeRegex(s: string): string {
  return s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
}

// Only plain field paths may be used as a Mongo sort key. Rejecting keys that
// start with "$" or contain anything other than [A-Za-z0-9_.] prevents an
// admin-supplied req.query.sort from injecting operator-prefixed keys
// (e.g. "$where") into the query object (CWE-943).
function isSafeSortField(field: unknown): field is string {
  return typeof field === "string" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(field);
}

function parseSort(req: express.Request, fallbackField = "_id"): Record<string, 1 | -1> {
  const direction = req.query.direction === "asc" ? 1 : -1;
  const requested = req.query.sort;
  const field = isSafeSortField(requested) ? requested : fallbackField;
  return { [field]: direction };
}

function parseDateRange(req: express.Request, field: string) {
  const range: Record<string, Date> = {};
  if (req.query.dateFrom) {
    const d = new Date(req.query.dateFrom as string);
    if (!isNaN(d.getTime())) range.$gte = d;
  }
  if (req.query.dateTo) {
    const d = new Date(req.query.dateTo as string);
    if (!isNaN(d.getTime())) range.$lte = d;
  }
  if (Object.keys(range).length === 0) return null;
  return { [field]: range };
}

function csvEscape(v: unknown): string {
  if (v == null) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function sendCsv(
  res: express.Response,
  filename: string,
  columns: string[],
  rows: Array<Record<string, unknown>>
) {
  const header = columns.join(",");
  const lines = rows.map((r) => columns.map((c) => csvEscape(r[c])).join(","));
  const body = [header, ...lines].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(body);
}

router.post("/queue/:name/:repo_id", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    const job = await queue.getJob(req.params.repo_id);
    if (!job) {
      return res.status(404).json({ error: "job_not_found" });
    }
    const state = await job.getState();
    if (state === "active") {
      return res.status(409).json({ error: "job_is_active", message: "Cannot retry an active job — wait for it to finish or remove it first." });
    }
    try {
      await job.retry();
    } catch {
      const { name, data, opts } = job;
      await job.remove().catch(() => {});
      await queue.add(name, data, opts);
    }
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.delete("/queue/:name/:repo_id", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    const jobId = req.params.repo_id;
    const job = await queue.getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: "job_not_found" });
    }

    const state = await job.getState();

    if (state === "active") {
      // Active jobs hold a worker lock — delete it so remove() succeeds
      const client = await queue.getBackend().client;
      const lockKey = queue.toKey(jobId) + ":lock";
      await client.del(lockKey);
      logger.info("cleared lock for active job", { queue: queue.name, jobId });
    }

    await job.remove();
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, req);
  }
});

// Bulk retry all failed in a queue
router.post("/queue/:name/retry-failed", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    const failed = await queue.getJobs(["failed"]);
    let count = 0;
    for (const j of failed) {
      try {
        await j.retry();
        count++;
      } catch {
        // ignore single job failures
      }
    }
    res.json({ retried: count, total: failed.length });
  } catch (error) {
    handleError(error, res, req);
  }
});

// Bulk drain all waiting/delayed
router.post("/queue/:name/drain", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    await queue.drain(true);
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.post("/queue/:name/pause", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    await queue.pause();
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.post("/queue/:name/resume", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    await queue.resume();
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.post("/queue/:name/empty", async (req, res) => {
  const queue = pickQueue(req.params.name);
  if (!queue) return res.status(404).json({ error: "queue_not_found" });
  try {
    await queue.obliterate({ force: true });
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.post("/queues/pause-all", async (_req, res) => {
  try {
    await Promise.all([downloadQueue.pause(), removeQueue.pause(), cacheQueue.pause()]);
    res.json({ ok: true });
  } catch (error) {
    handleError(error, res, _req);
  }
});

const queueStatsCache = new Map<
  string,
  { data: Record<string, unknown>; ts: number }
>();
const QUEUE_STATS_CACHE_TTL = 15_000;

async function queueStats(queueKey: keyof typeof WORKER_CONCURRENCY, queue: Queue) {
  const cached = queueStatsCache.get(queueKey);
  if (cached && Date.now() - cached.ts < QUEUE_STATS_CACHE_TTL) return cached.data;

  const [counts, workers, paused, metrics24h] =
    await Promise.all([
      queue.getJobCounts(...QUEUE_STATES),
      queue.getWorkers().catch(() => []),
      queue.isPaused().catch(() => false),
      queryMetrics(queueKey, 1440),
    ]);

  const workerCount = workers.length;
  // getWorkers() returns Redis client entries, which carry no worker options.
  const concurrency = workerCount > 0 ? WORKER_CONCURRENCY[queueKey] : null;

  let completed24h = 0;
  let failed24h = 0;
  for (const p of metrics24h) {
    completed24h += p.completed;
    failed24h += p.failed;
  }

  const data = {
    counts,
    paused,
    workers: workerCount,
    concurrency,
    completed24h,
    failed24h,
  };
  queueStatsCache.set(queueKey, { data, ts: Date.now() });
  return data;
}

const RANGE_MINUTES: Record<string, number> = {
  "1h": 60,
  "6h": 360,
  "24h": 1440,
  "7d": 10080,
};

router.get("/queues/metrics", dashboardCache, async (req, res) => {
  const queueName = String(req.query.queue || "download");
  if (!pickQueue(queueName)) return res.status(404).json({ error: "queue_not_found" });
  const range = String(req.query.range || "1h");
  const minutes = RANGE_MINUTES[range] || 60;
  try {
    const points = await queryMetrics(queueName, minutes);
    res.json({ queue: queueName, range, points });
  } catch (error) {
    handleError(error, res, req);
  }
});

const queuesCache = new AsyncCache<{ queues: unknown; selectedQueue: string; jobs: Record<string, unknown>[] }>(10_000, 3);

router.get("/queues", dashboardCache, async (req, res) => {
  const search = req.query.search ? String(req.query.search).toLowerCase() : "";
  const queueName = req.query.queue ? String(req.query.queue) : "";
  const allQueues: { key: keyof typeof WORKER_CONCURRENCY; label: string; queue: Queue }[] = [
    { key: "download", label: "Download", queue: downloadQueue },
    { key: "remove", label: "Remove", queue: removeQueue },
    { key: "cache", label: "Cache cleanup", queue: cacheQueue },
  ];

  const target = queueName
    ? allQueues.find((q) => q.key === queueName)
    : allQueues[0];
  const targetQueue = target ? target.queue : downloadQueue;

  const data = await queuesCache.get(target?.key || "download", async () => {
  const [statsResults, ...jobsByState] = await Promise.all([
    Promise.all(
      allQueues.map(async (q) => ({
        key: q.key,
        label: q.label,
        ...(await queueStats(q.key, q.queue)),
      }))
    ),
    ...QUEUE_STATES.map(async (state) => {
      const jobs = await targetQueue.getJobs([state], 0, 199);
      return jobs.map((j) => {
        // asJSON() serializes these fields to strings; the dashboard needs
        // the objects (payload repoId, stack lines, failure reason).
        const json: Record<string, unknown> = {
          ...j.asJSON(),
          data: j.data,
          failedReason: j.failedReason,
          stacktrace: j.stacktrace,
          returnvalue: j.returnvalue,
          _state: state,
        };
        if (state === "delayed" && j.delay > 0) {
          json.delayUntil = j.timestamp + j.delay;
        }
        return json;
      });
    }),
  ]);

  const allJobs = (jobsByState as Record<string, unknown>[][]).flat();

  const stateOrder: Record<string, number> = {
    active: 0, waiting: 1, delayed: 2, failed: 3, completed: 4,
  };
  allJobs.sort((a, b) => (stateOrder[a._state as string] ?? 9) - (stateOrder[b._state as string] ?? 9));

  return {
    queues: statsResults,
    selectedQueue: target?.key || "download",
    jobs: allJobs,
  };
  });
  const matches = (job: { id?: string | undefined; name?: string }) => {
    if (!search) return true;
    return (
      (job.id || "").toLowerCase().includes(search) ||
      (job.name || "").toLowerCase().includes(search)
    );
  };
  res.json({ ...data, jobs: data.jobs.filter(matches) });
});

// Errors captured by the logger sink. Server-paginated to avoid pulling
// the full ERROR_LOG_MAX entries on every poll — payloads can be a few KB
// each once detail() enrichment is included.
router.get("/errors", async (req, res) => {
  if (errorLogActive >= ERROR_LOG_CONCURRENCY) {
    return res.status(503).json({ available: false, error: "logging_busy" });
  }
  errorLogActive++;
  try {
    const client = await getErrorLogClient();
    if (!client) {
      return res.json({
        entries: [],
        offset: 0,
        limit: 0,
        total: 0,
        max: ERROR_LOG_MAX,
        available: false,
        redisCollecting: process.env.LOG_REDIS_MIRROR !== "off",
      });
    }
    const offset = Math.max(0, parseInt(String(req.query.offset || "0"), 10) || 0);
    const limit = Math.min(
      ERROR_LOG_MAX,
      Math.max(1, parseInt(String(req.query.limit || "250"), 10) || 250)
    );
    const stop = offset + limit - 1;
    const [raw, total] = await Promise.all([
      client.lRange(ERROR_LOG_KEY, offset, stop),
      client.lLen(ERROR_LOG_KEY),
    ]);
    const entries = raw.map((s) => {
      try {
        return safeRedisLog(JSON.parse(s));
      } catch {
        return null;
      }
    }).filter(Boolean);
    res.json({
      entries,
      offset,
      limit,
      total,
      nextOffset: offset + raw.length,
      redactedEntries: raw.length - entries.length,
      max: ERROR_LOG_MAX,
      available: true,
      redisCollecting: process.env.LOG_REDIS_MIRROR !== "off",
    });
  } catch (error) {
    handleError(error, res, req);
  } finally {
    errorLogActive--;
  }
});

// Aggregated stats from the precomputed hourly counters (HINCRBY on each
// persistError). No JSON parsing of stored entries — O(48 small HGETALLs).
router.get("/errors/stats", dashboardCache, async (req, res) => {
  if (errorLogActive >= ERROR_LOG_CONCURRENCY) {
    return res.status(503).json({ available: false, error: "logging_busy" });
  }
  errorLogActive++;
  try {
    if (
      errorStatsCache &&
      Date.now() - errorStatsCache.ts < ERROR_STATS_CACHE_TTL
    ) {
      return res.json(errorStatsCache.data);
    }

    const client = await getErrorLogClient();
    if (!client) {
      const data = {
        available: false,
        last24h: 0,
        prev24h: 0,
        severity: { error: 0, warn: 0, info: 0 },
        unique: { error: 0, warn: 0, info: 0 },
        buckets: [],
        dropped: getInProcessDropped(),
      };
      return res.json(data);
    }
    const now = new Date();
    function hourKey(d: Date) {
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      const day = String(d.getUTCDate()).padStart(2, "0");
      const h = String(d.getUTCHours()).padStart(2, "0");
      return `${ERROR_LOG_HOURLY_PREFIX}${y}${m}${day}${h}`;
    }
    const currentKeys: string[] = [];
    const prevKeys: string[] = [];
    const bucketHourTs: number[] = [];
    for (let i = 23; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 3600 * 1000);
      const anchor = new Date(
        Date.UTC(
          d.getUTCFullYear(),
          d.getUTCMonth(),
          d.getUTCDate(),
          d.getUTCHours()
        )
      );
      currentKeys.push(hourKey(anchor));
      bucketHourTs.push(anchor.getTime() + 3600 * 1000);
    }
    for (let i = 47; i >= 24; i--) {
      const d = new Date(now.getTime() - i * 3600 * 1000);
      const anchor = new Date(
        Date.UTC(
          d.getUTCFullYear(),
          d.getUTCMonth(),
          d.getUTCDate(),
          d.getUTCHours()
        )
      );
      prevKeys.push(hourKey(anchor));
    }
    const pipe = client.multi();
    for (const k of currentKeys) pipe.hGetAll(k);
    for (const k of prevKeys) pipe.hmGet(k, ["total"]);
    pipe.get(ERROR_LOG_DROPPED_KEY);
    const results = (await pipe.exec()) as unknown[];
    const currentHashes = results.slice(0, currentKeys.length) as Record<
      string,
      string
    >[];
    const prevTotals = results.slice(
      currentKeys.length,
      currentKeys.length + prevKeys.length
    ) as (string | null)[][];
    const droppedRedis =
      parseInt(String(results[results.length - 1] || "0"), 10) || 0;

    const buckets: {
      hour: number;
      error: number;
      warn: number;
      info: number;
    }[] = [];
    const sev = { error: 0, warn: 0, info: 0 };
    const uniqueCodes: Record<"error" | "warn" | "info", Set<string>> = {
      error: new Set(),
      warn: new Set(),
      info: new Set(),
    };
    let last24h = 0;
    currentHashes.forEach((h, i) => {
      const flat = h || {};
      const e = parseInt(flat["bucket:error"] || "0", 10) || 0;
      const w = parseInt(flat["bucket:warn"] || "0", 10) || 0;
      const inf = parseInt(flat["bucket:info"] || "0", 10) || 0;
      buckets.push({ hour: bucketHourTs[i], error: e, warn: w, info: inf });
      sev.error += e;
      sev.warn += w;
      sev.info += inf;
      last24h += parseInt(flat.total || "0", 10) || 0;
      for (const k of Object.keys(flat)) {
        if (!k.startsWith("cb:")) continue;
        const sep = k.indexOf(":", 3);
        if (sep < 0) continue;
        const b = k.slice(3, sep) as "error" | "warn" | "info";
        const code = k.slice(sep + 1);
        if (b in uniqueCodes) uniqueCodes[b].add(code);
      }
    });
    let prev24h = 0;
    for (const row of prevTotals) {
      prev24h += parseInt((row && row[0]) || "0", 10) || 0;
    }

    const data = {
      available: true,
      last24h,
      prev24h,
      severity: sev,
      unique: {
        error: uniqueCodes.error.size,
        warn: uniqueCodes.warn.size,
        info: uniqueCodes.info.size,
      },
      buckets,
      dropped: droppedRedis + getInProcessDropped(),
    };
    errorStatsCache = { data, ts: Date.now() };
    res.json(data);
  } catch (error) {
    handleError(error, res, req);
  } finally {
    errorLogActive--;
  }
});

router.delete("/errors", async (req, res) => {
  if (errorLogActive >= ERROR_LOG_CONCURRENCY) {
    return res.status(503).json({ available: false, error: "logging_busy" });
  }
  errorLogActive++;
  try {
    const client = await getErrorLogClient();
    if (!client) return res.json({ ok: true, cleared: 0 });
    const len = await client.lLen(ERROR_LOG_KEY);
    // SCAN the hourly counter keys and del them along with the list and
    // dropped counter so the admin page comes back to a clean slate.
    const hourlyKeys: string[] = [];
    let cursor = "0";
    do {
      const reply = await client.scan(cursor, {
        MATCH: `${ERROR_LOG_HOURLY_PREFIX}*`,
        COUNT: 100,
      });
      cursor = reply.cursor;
      for (const k of reply.keys) hourlyKeys.push(k);
    } while (cursor !== "0");
    const pipe = client.multi();
    pipe.del(ERROR_LOG_KEY);
    pipe.del(ERROR_LOG_DROPPED_KEY);
    if (hourlyKeys.length) pipe.del(hourlyKeys);
    await pipe.exec();
    errorStatsCache = null;
    res.json({ ok: true, cleared: len, hourlyCleared: hourlyKeys.length });
  } catch (error) {
    handleError(error, res, req);
  } finally {
    errorLogActive--;
  }
});

// System overview endpoint: process metrics, queue health, DB counts, daily history
router.get("/overview", async (req, res) => {
  try {
    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const cpus = os.cpus();
    const cpuCount = cpus.length;

    // Average CPU load (1-min) as percentage
    const loadAvg1m = os.loadavg()[0];
    const cpuPercent = Math.round((loadAvg1m / cpuCount) * 100);

    // Disk usage via df (root partition)
    let diskTotal = 0, diskUsed = 0, diskFree = 0, diskPercent = 0, diskMount = "/";
    try {
      const dfOut = await diskUsageCache.get("root", async () => {
        const result = await execFileAsync("df", ["-k", "/"], { timeout: 3000, maxBuffer: 16384 });
        return result.stdout;
      });
      const lines = dfOut.trim().split("\n");
      if (lines.length >= 2) {
        const cols = lines[1].split(/\s+/);
        diskTotal = parseInt(cols[1], 10) * 1024 || 0;
        diskUsed = parseInt(cols[2], 10) * 1024 || 0;
        diskFree = parseInt(cols[3], 10) * 1024 || 0;
        diskPercent = diskTotal ? Math.round((diskUsed / diskTotal) * 100) : 0;
        diskMount = cols[cols.length - 1] || "/";
      }
    } catch {
      // df not available or timed out
    }

    const now24h = new Date(Date.now() - 24 * 3600 * 1000);

    const [
      statusBreakdown,
      recentErrors,
      totalUsers,
      totalConferences,
      totalRepos,
      activeRepos24h,
      newRepos24h,
      newUsers24h,
      dCounts,
      rCounts,
      cCounts,
    ] = await Promise.all([
      cachedStatusBreakdown(),
      AnonymizedRepositoryModel.countDocuments({
        status: RepositoryStatus.ERROR,
        statusDate: { $gte: now24h },
      }),
      UserModel.estimatedDocumentCount(),
      ConferenceModel.estimatedDocumentCount(),
      AnonymizedRepositoryModel.estimatedDocumentCount(),
      AnonymizedRepositoryModel.countDocuments({
        lastView: { $gte: now24h },
      }),
      AnonymizedRepositoryModel.countDocuments({
        anonymizeDate: { $gte: now24h },
      }),
      UserModel.countDocuments({
        dateOfEntry: { $gte: now24h },
      }),
      downloadQueue.getJobCounts(...QUEUE_STATES),
      removeQueue.getJobCounts(...QUEUE_STATES),
      cacheQueue.getJobCounts(...QUEUE_STATES),
    ]);

    // Error stats (from Redis hourly counters)
    let errorStats = { last24h: 0, severity: { error: 0, warn: 0, info: 0 } };
    if (errorLogActive < ERROR_LOG_CONCURRENCY) {
      errorLogActive++;
      try {
        const client = await getErrorLogClient();
        if (client) {
          const nowDate = new Date();
          const keys: string[] = [];
          for (let i = 23; i >= 0; i--) {
            const d = new Date(nowDate.getTime() - i * 3600 * 1000);
            const anchor = new Date(
              Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())
            );
            const y = anchor.getUTCFullYear();
            const m = String(anchor.getUTCMonth() + 1).padStart(2, "0");
            const day = String(anchor.getUTCDate()).padStart(2, "0");
            const h = String(anchor.getUTCHours()).padStart(2, "0");
            keys.push(`${ERROR_LOG_HOURLY_PREFIX}${y}${m}${day}${h}`);
          }
          const pipe = client.multi();
          for (const k of keys) pipe.hGetAll(k);
          const results = (await pipe.exec()) as unknown as Record<string, string>[];
          let total = 0;
          const sev = { error: 0, warn: 0, info: 0 };
          for (const h of results) {
            const flat = h || {};
            total += parseInt(flat.total || "0", 10) || 0;
            sev.error += parseInt(flat["bucket:error"] || "0", 10) || 0;
            sev.warn += parseInt(flat["bucket:warn"] || "0", 10) || 0;
            sev.info += parseInt(flat["bucket:info"] || "0", 10) || 0;
          }
          errorStats = { last24h: total, severity: sev };
        }
      } catch {
        // Redis unavailable — keep defaults
      } finally {
        errorLogActive--;
      }
    }

    // Daily history (last 30 days) from DailyStatsModel
    let history: HomeStatsHistoryRow[] = [];
    try {
      const { default: DailyStatsModel } = await import(
        "../../core/model/dailyStats/dailyStats.model"
      );
      const since = new Date();
      since.setUTCDate(since.getUTCDate() - 29);
      since.setUTCHours(0, 0, 0, 0);
      const docs = await DailyStatsModel.find({ date: { $gte: since } })
        .sort({ date: 1 })
        .lean();
      const rows = docs.map((d) => ({
        date: d.date,
        nbRepositories: d.nbRepositories,
        nbUsers: d.nbUsers,
        nbPageViews: d.nbPageViews,
        nbPullRequests: d.nbPullRequests,
      }));
      history = mergeCurrentStatsIntoHistory(rows, await getCurrentStats());
    } catch {
      // DailyStats collection might not exist yet
    }

    res.json({
      system: {
        platform: os.platform(),
        arch: os.arch(),
        nodeVersion: process.version,
        uptime: process.uptime(),
        cpuCount,
        cpuPercent,
        loadAvg: os.loadavg(),
        memTotal: totalMem,
        memFree: freeMem,
        memUsed: totalMem - freeMem,
        memPercent: Math.round(((totalMem - freeMem) / totalMem) * 100),
        processRss: mem.rss,
        processHeapUsed: mem.heapUsed,
        processHeapTotal: mem.heapTotal,
        diskTotal,
        diskUsed,
        diskFree,
        diskPercent,
        diskMount,
      },
      repos: {
        total: totalRepos,
        statusBreakdown,
        totalStorage: statusBreakdown.reduce(
          (total, row) => total + (row.storage || 0),
          0
        ),
        recentErrors24h: recentErrors,
        activeRepos24h,
        newRepos24h,
      },
      users: {
        total: totalUsers,
        newUsers24h,
      },
      conferences: {
        total: totalConferences,
      },
      queues: {
        download: dCounts,
        remove: rCounts,
        cache: cCounts,
      },
      errors: errorStats,
      history,
    });
  } catch (error) {
    handleError(error, res, req);
  }
});

// Global stats endpoint: counts by status, total disk, recent failures
router.get("/stats", async (req, res) => {
  try {
    const [statusBreakdown, recentErrors, totalUsers, totalConferences] =
      await Promise.all([
        cachedStatusBreakdown(),
        AnonymizedRepositoryModel.countDocuments({
          status: RepositoryStatus.ERROR,
          statusDate: { $gte: new Date(Date.now() - 1000 * 60 * 60 * 24) },
        }),
        UserModel.estimatedDocumentCount(),
        ConferenceModel.estimatedDocumentCount(),
      ]);
    res.json({
      statusBreakdown,
      totalStorage: statusBreakdown.reduce(
        (total, row) => total + (row.storage || 0),
        0
      ),
      recentErrors24h: recentErrors,
      totalUsers,
      totalConferences,
    });
  } catch (error) {
    handleError(error, res, req);
  }
});

router.get("/repos", async (req, res) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = Math.min(parseInt(req.query.limit as string) || 10, 1000);
  const ready = req.query.ready == "true";
  const error = req.query.error == "true";
  const preparing = req.query.preparing == "true";
  const remove = req.query.removed == "true";
  const expired = req.query.expired == "true";

  const sort = parseSort(req);
  const query: Record<string, unknown>[] = [];

  // multi-field search: repoId, source.repositoryName, statusMessage, conference
  if (req.query.search) {
    const search = req.query.search as string;
    // Most searches are a repository ID or owner/name copied from a link or
    // the errors page. Those use the indexes; a case-insensitive substring
    // regex scans all 300k repositories (5 s, three times per page).
    const exact = await exactRepositoryMatches(search);
    if (exact.length) {
      query.push({ _id: { $in: exact } });
    } else {
      const re = { $regex: escapeRegex(repositorySearchTerm(search)), $options: "i" };
      query.push({
        $or: [
          { repoId: re },
          { "source.repositoryName": re },
          { statusMessage: re },
          { conference: re },
        ],
      });
    }
  }

  // filter by owner username
  if (req.query.owner) {
    const ownerUsername = req.query.owner as string;
    const ownerDoc = await UserModel.findOne({ username: ownerUsername }, { _id: 1 });
    if (!ownerDoc) {
      return res.json({ query: { $and: query }, page, total: 0, sort, results: [], statusCounts: [], totalSize: 0 });
    }
    query.push({ owner: ownerDoc._id });
  }

  // filter by conference
  if (req.query.conference) {
    query.push({ conference: req.query.conference });
  }

  // date range filter on anonymizeDate
  const dateFilter = parseDateRange(req, "anonymizeDate");
  if (dateFilter) query.push(dateFilter);

  const status: { status: string }[] = [];
  if (ready) status.push({ status: "ready" });
  if (error) status.push({ status: "error" });
  if (expired) {
    status.push({ status: "expiring" });
    status.push({ status: "expired" });
  }
  if (remove) {
    status.push({ status: "removing" });
    status.push({ status: "removed" });
  }
  if (preparing) {
    status.push({ status: "preparing" });
    status.push({ status: "download" });
  }
  if (status.length > 0) {
    query.push({ $or: status });
  }

  const filter = query.length ? { $and: query } : {};
  const skipIndex = (page - 1) * limit;

  // CSV export branch
  if (req.query.format === "csv") {
    const all = await AnonymizedRepositoryModel.find(filter).sort(sort).limit(50000).lean();
    const rows = all.map((r) => ({
      repoId: r.repoId,
      status: r.status,
      statusMessage: r.statusMessage || "",
      anonymizeDate: r.anonymizeDate ? new Date(r.anonymizeDate).toISOString() : "",
      lastView: r.lastView ? new Date(r.lastView).toISOString() : "",
      pageView: r.pageView || 0,
      sourceRepository: r.source?.repositoryName || "",
      sourceBranch: r.source?.branch || "",
      sourceCommit: r.source?.commit || "",
      conference: r.conference || "",
      storage: r.size?.storage || 0,
      terms: (r.options?.terms || []).length,
    }));
    return sendCsv(
      res,
      `repositories-${new Date().toISOString().slice(0, 10)}.csv`,
      Object.keys(rows[0] || { repoId: 1 }),
      rows
    );
  }

  const [total, results, statusCounts] = await Promise.all([
    AnonymizedRepositoryModel.find(filter).countDocuments(),
    AnonymizedRepositoryModel.find(filter)
      .skip(skipIndex)
      .sort(sort)
      .limit(limit)
      .exec(),
    AnonymizedRepositoryModel.aggregate([
      { $match: filter },
      { $group: { _id: "$status", count: { $sum: 1 }, storage: { $sum: "$size.storage" } } },
    ]),
  ]);
  res.json({
    query: filter,
    page,
    total,
    sort,
    results: await withOwnerNames(results),
    statusCounts,
    totalSize: statusCounts.reduce(
      (total, row) => total + (row.storage || 0),
      0
    ),
  });
});

// Repositories store the owner's _id; admin pages show and link the username.
async function withOwnerNames(repos: { owner?: unknown; toJSON(): object }[]) {
  const ids = [...new Set(repos.map((repo) => String(repo.owner || "")).filter(Boolean))];
  const owners = ids.length ? await UserModel.find({ _id: { $in: ids } }, { username: 1 }).lean() : [];
  const names = new Map(owners.map((owner) => [String(owner._id), owner.username]));
  return repos.map((repo) => ({ ...repo.toJSON(), ownerName: names.get(String(repo.owner)) }));
}

// One repository with its owner and its queue jobs, for the admin repository page.
router.get(
  "/repos/:repoId",
  async (req: express.Request, res: express.Response) => {
    const repo = await getRepo(req, res, { nocheck: true });
    if (!repo) return;
    try {
      const queues = [["download", downloadQueue], ["remove", removeQueue], ["cache", cacheQueue]] as const;
      const [owner, jobs] = await Promise.all([
        UserModel.findById(repo.model.owner, { username: 1, photo: 1, status: 1, isAdmin: 1 }).lean(),
        Promise.all(queues.map(async ([key, queue]) => {
          const job = await queue?.getJob(`repo-${repo.repoId}`).catch(() => undefined);
          return job ? { queue: key, id: job.id, state: await job.getState(), failedReason: job.failedReason, timestamp: job.timestamp } : null;
        })),
      ]);
      res.json({
        ...repo.model.toJSON(),
        ownerName: owner?.username,
        ownerInfo: owner && { username: owner.username, photo: owner.photo, status: owner.status, isAdmin: !!owner.isAdmin },
        jobs: jobs.filter(Boolean),
      });
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

// delete a repository
router.delete(
  "/repos/:repoId/",
  async (req: express.Request, res: express.Response) => {
    const repo = await getRepo(req, res, { nocheck: true });
    if (!repo) return;
    try {
      await cacheQueue.add(repo.repoId, { repoId: repo.repoId, ...jobTrace(repo.model.owner) }, { jobId: `repo-${repo.repoId}` });
      return res.json({ status: repo.status });
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

// Live GitHub info for a repository (admin diagnostic)
router.get(
  "/repos/:repoId/github",
  async (req: express.Request, res: express.Response) => {
    try {
      const repo = await getRepo(req, res, { nocheck: true });
      if (!repo) return;

      let token: string | undefined;
      try {
        token = await getToken(repo);
      } catch {
        token = undefined;
      }
      const oct = octokit(token || "");
      const fullName = repo.model.source?.repositoryName || "";
      const [owner, name] = fullName.split("/");
      if (!owner || !name) {
        return res.status(400).json({ error: "invalid_source_repository" });
      }

      const out: Record<string, unknown> = {
        source: { owner, repo: name, branch: repo.model.source?.branch, commit: repo.model.source?.commit },
      };
      try {
        const info = await oct.repos.get({ owner, repo: name });
        out.repository = {
          fullName: info.data.full_name,
          private: info.data.private,
          archived: info.data.archived,
          disabled: info.data.disabled,
          defaultBranch: info.data.default_branch,
          description: info.data.description,
          stargazers: info.data.stargazers_count,
          watchers: info.data.watchers_count,
          forks: info.data.forks_count,
          openIssues: info.data.open_issues_count,
          size: info.data.size,
          language: info.data.language,
          license: info.data.license?.spdx_id,
          createdAt: info.data.created_at,
          updatedAt: info.data.updated_at,
          pushedAt: info.data.pushed_at,
          htmlUrl: info.data.html_url,
          topics: info.data.topics,
        };
      } catch (e) {
        out.repositoryError = (e as Error)?.message || String(e);
      }
      try {
        if (repo.model.source?.branch) {
          const br = await oct.repos.getBranch({ owner, repo: name, branch: repo.model.source.branch });
          out.branch = {
            name: br.data.name,
            protected: br.data.protected,
            commitSha: br.data.commit?.sha,
          };
        }
      } catch (e) {
        out.branchError = (e as Error)?.message || String(e);
      }
      try {
        if (repo.model.source?.commit) {
          const c = await oct.repos.getCommit({ owner, repo: name, ref: repo.model.source.commit });
          out.commit = {
            sha: c.data.sha,
            message: c.data.commit?.message,
            author: c.data.commit?.author,
            committer: c.data.commit?.committer,
            htmlUrl: c.data.html_url,
            stats: c.data.stats,
            filesChanged: c.data.files?.length,
          };
        }
      } catch (e) {
        out.commitError = (e as Error)?.message || String(e);
      }
      try {
        const r = await oct.rateLimit.get();
        out.rateLimit = {
          remaining: r.data.rate.remaining,
          limit: r.data.rate.limit,
          reset: new Date(r.data.rate.reset * 1000).toISOString(),
        };
      } catch {
        // ignore
      }
      res.json(out);
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

router.get("/users", async (req, res) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = Math.min(parseInt(req.query.limit as string) || 10, 1000);
  const skipIndex = (page - 1) * limit;

  const sort = parseSort(req);
  const filter: Record<string, unknown> = {};
  if (req.query.search) {
    const escaped = escapeRegex(req.query.search as string);
    filter.$or = [
      { username: { $regex: escaped, $options: "i" } },
      { "emails.email": { $regex: escaped, $options: "i" } },
    ];
  }
  if (req.query.status) {
    filter.status = req.query.status;
  }
  if (req.query.role === "admin") {
    filter.isAdmin = true;
  }
  const dateFilter = parseDateRange(req, "dateOfEntry");
  if (dateFilter) Object.assign(filter, dateFilter);

  // CSV export
  if (req.query.format === "csv") {
    const all = await UserModel.find(filter).sort(sort).limit(50000).lean();
    const rows = all.map((u) => ({
      username: u.username,
      email: u.emails?.[0]?.email || "",
      status: u.status,
      isAdmin: !!u.isAdmin,
      repoCount: (u.repositories || []).length,
      dateOfEntry: u.dateOfEntry ? new Date(u.dateOfEntry).toISOString() : "",
    }));
    return sendCsv(
      res,
      `users-${new Date().toISOString().slice(0, 10)}.csv`,
      ["username", "email", "status", "isAdmin", "repoCount", "dateOfEntry"],
      rows
    );
  }

  const [total, results, statusCounts] = await Promise.all([
    UserModel.find(filter).countDocuments(),
    UserModel.aggregate([
      { $match: filter },
      { $sort: sort },
      { $skip: skipIndex },
      { $limit: limit },
      {
        $addFields: {
          repoCount: { $size: { $ifNull: ["$repositories", []] } },
        },
      },
      { $project: { accessTokens: 0, apiTokens: 0 } },
    ]),
    UserModel.aggregate([
      { $match: filter },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);

  res.json({ query: filter, page, total, sort, results, statusCounts });
});
// Log records carry the internal user _id, never the username. An _id is
// asked for explicitly as "id:<_id>": a GitHub login can also be 24 hex
// characters, and ban or promote must never hit a different account.
export function adminUserFilter(param: string) {
  const id = /^id:([a-f0-9]{24})$/.exec(param);
  return id ? { _id: id[1] } : { username: param };
}

router.get(
  "/users/:username",
  async (req: express.Request, res: express.Response) => {
    try {
      const model = await UserModel.findOne(adminUserFilter(String(req.params.username))).populate({
        path: "repositories",
        model: "Repository",
        foreignField: "_id",
        localField: "repositories",
      });
      if (!model) {
        req.logout((error) =>
          logger.error("logout failed", serializeError(error))
        );
        throw new AnonymousError("user_not_found", {
          httpStatus: 404,
        });
      }
      const user = new User(model);
      res.json(user);
    } catch (error) {
      handleError(error, res, req);
    }
  }
);
router.get(
  "/users/:username/repos",
  async (req: express.Request, res: express.Response) => {
    try {
      const model = await UserModel.findOne(adminUserFilter(String(req.params.username)));
      if (!model) {
        req.logout((error) =>
          logger.error("logout failed", serializeError(error))
        );
        throw new AnonymousError("user_not_found", {
          httpStatus: 404,
        });
      }
      const user = new User(model);
      const repos = await user.getRepositories();
      res.json(repos);
    } catch (error) {
      handleError(error, res, req);
    }
  }
);
router.post(
  "/users/:username/ban",
  async (req: express.Request, res: express.Response) => {
    try {
      const user = await UserModel.findOne(adminUserFilter(String(req.params.username)));
      if (!user) {
        throw new AnonymousError("user_not_found", { httpStatus: 404 });
      }
      await UserModel.updateOne(
        { _id: user._id },
        { $set: { status: "banned" } }
      );
      const repos = await AnonymizedRepositoryModel.find(
        { owner: user._id, status: { $nin: [RepositoryStatus.REMOVED, RepositoryStatus.REMOVING] } },
        { repoId: 1 }
      ).lean();
      let queued = 0;
      for (const repo of repos) {
        try {
          await AnonymizedRepositoryModel.updateOne(
            { repoId: repo.repoId },
            { $set: { status: "removing", statusDate: new Date() } }
          ).exec();
          await addRemovalJob(repo.repoId);
          queued++;
        } catch {
          // job may already exist in the queue
        }
      }
      res.json({ ok: true, reposQueued: queued });
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

router.post(
  "/users/:username/activate",
  async (req: express.Request, res: express.Response) => {
    try {
      const result = await UserModel.updateOne(
        adminUserFilter(String(req.params.username)),
        { $set: { status: "active" } }
      );
      if (result.matchedCount === 0) {
        throw new AnonymousError("user_not_found", { httpStatus: 404 });
      }
      res.json({ ok: true });
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

router.post(
  "/users/:username/promote",
  async (req: express.Request, res: express.Response) => {
    try {
      const result = await UserModel.updateOne(
        adminUserFilter(String(req.params.username)),
        { $set: { isAdmin: true } }
      );
      if (result.matchedCount === 0) {
        throw new AnonymousError("user_not_found", { httpStatus: 404 });
      }
      res.json({ ok: true });
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

router.post(
  "/users/:username/demote",
  async (req: express.Request, res: express.Response) => {
    try {
      const result = await UserModel.updateOne(
        adminUserFilter(String(req.params.username)),
        { $set: { isAdmin: false } }
      );
      if (result.matchedCount === 0) {
        throw new AnonymousError("user_not_found", { httpStatus: 404 });
      }
      res.json({ ok: true });
    } catch (error) {
      handleError(error, res, req);
    }
  }
);

router.get("/conferences", async (req, res) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = Math.min(parseInt(req.query.limit as string) || 10, 1000);
  const skipIndex = (page - 1) * limit;

  const ready = req.query.ready == "true";
  const error = req.query.error == "true";
  const preparing = req.query.preparing == "true";
  const expired = req.query.expired == "true";
  const removed = req.query.removed == "true";

  const sort = parseSort(req);
  const query: Record<string, unknown>[] = [];

  if (req.query.search) {
    const escaped = escapeRegex(req.query.search as string);
    const re = { $regex: escaped, $options: "i" };
    query.push({
      $or: [
        { name: re },
        { conferenceID: re },
      ],
    });
  }

  const dateFilter = parseDateRange(req, "startDate");
  if (dateFilter) query.push(dateFilter);

  const status: { status: string }[] = [];
  if (ready) status.push({ status: "ready" });
  if (error) status.push({ status: "error" });
  if (preparing) status.push({ status: "preparing" });
  if (expired) status.push({ status: "expired" });
  if (removed) status.push({ status: "removed" });
  if (status.length > 0) {
    query.push({ $or: status });
  }

  const filter = query.length ? { $and: query } : {};

  if (req.query.format === "csv") {
    const all = await ConferenceModel.find(filter).sort(sort).limit(50000).lean();
    const rows = all.map((c) => ({
      conferenceID: c.conferenceID,
      name: c.name,
      status: c.status,
      price: conferencePrice(c),
      repoCount: (c.repositories || []).length,
      startDate: c.startDate ? new Date(c.startDate).toISOString() : "",
      endDate: c.endDate ? new Date(c.endDate).toISOString() : "",
    }));
    return sendCsv(
      res,
      `conferences-${new Date().toISOString().slice(0, 10)}.csv`,
      ["conferenceID", "name", "status", "price", "repoCount", "startDate", "endDate"],
      rows
    );
  }

  const [total, results, statusCounts] = await Promise.all([
    ConferenceModel.find(filter).countDocuments(),
    ConferenceModel.find(filter).sort(sort).limit(limit).skip(skipIndex),
    ConferenceModel.aggregate([
      { $match: filter },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);
  res.json({ query: filter, page, total, sort, results, statusCounts });
});

export default router;
