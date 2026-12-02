import { loggedJob } from "../log-job";
import { githubQuotaKey } from "../../core/github-token-context";
import { isExpectedDownloadFailure } from "../../core/repository-failure-status";
import { SandboxedJob, UnrecoverableError } from "bullmq";
import { config } from "dotenv";
config();
import { notifyOwnerAccessProblem } from "../../core/owner-notifications";
import { getRepository as getRepositoryImport } from "../../server/database";
import { RepositoryStatus } from "../../core/types";
import { RepoJobData } from "../index";
import { createLogger, serializeError } from "../../core/logger";
import { RateLimitDelayError, getRedisGateResetAt, setRedisGateFromWorker, getToken } from "../../core/GitHubUtils";
import { DelayedError } from "bullmq";

const logger = createLogger("queue:download");

export default loggedJob("download", async function (job: SandboxedJob<RepoJobData, void>) {
  const {
    connect,
    getRepository,
  }: {
    connect: () => Promise<void>;
    getRepository: typeof getRepositoryImport;
  } = require("../../server/database");
  logger.info("queued for download", { repoId: job.data.repoId });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let statusInterval: any = null;
  await connect();

  const repo = await getRepository(job.data.repoId);
  if ([RepositoryStatus.ARCHIVED, RepositoryStatus.REMOVING, RepositoryStatus.REMOVED,
    RepositoryStatus.EXPIRING, RepositoryStatus.EXPIRED].some((status) => status === repo.status)) return;
  repo.protectLifecycle = true;
  let token: string;
  try { token = await getToken(repo); }
  catch (error) {
    await repo.updateStatus(RepositoryStatus.ERROR, error instanceof Error ? error.message : "github_app_reconnect_required");
    throw error;
  }
  const tokenKey = githubQuotaKey(token);

  const gateResetAt = await getRedisGateResetAt(tokenKey);
  if (gateResetAt > 0) {
    const delaySec = Math.ceil((gateResetAt - Date.now()) / 1000);
    logger.info("rate limit gate active, delaying job before work", {
      repoId: job.data.repoId,
      delaySec,
      resetAt: new Date(gateResetAt).toISOString(),
    });
    await repo.updateStatus(
      RepositoryStatus.QUEUE,
      `rate_limited:${gateResetAt}`
    );
    await job.moveToDelayed(gateResetAt);
    throw new DelayedError();
  }
  let tickPromise: Promise<void> | null = null;
  try {
    let progress: { status: string } | null = null;
    statusInterval = setInterval(() => {
      if (tickPromise) return;
      tickPromise = (async () => {
        try {
          if (
            repo.status == RepositoryStatus.READY ||
            repo.status == RepositoryStatus.ERROR
          ) {
            clearInterval(statusInterval);
            return;
          }
          if (
            progress &&
            repo.status &&
            repo.model.statusMessage !== progress?.status
          ) {
            logger.debug("progress", {
              repoId: job.data.repoId,
              status: progress.status,
            });
            await repo.updateProgressMessage(progress?.status || "");
          }
        } catch {
          // ignore error
        } finally {
          tickPromise = null;
        }
      })();
    }, 1000);
    function updateProgress(obj: { status: string } | string) {
      const o = typeof obj === "string" ? { status: obj } : obj;
      progress = o;
      job.updateProgress(o);
    }
    try {
      await repo.resetSate(RepositoryStatus.PREPARING, "");
      await repo.anonymize(updateProgress);
      clearInterval(statusInterval);
      if (tickPromise) await tickPromise;
      await repo.updateStatus(RepositoryStatus.READY, "");
      logger.info("downloaded", { repoId: job.data.repoId });
    } catch (error) {
      clearInterval(statusInterval);
      if (error instanceof Error && error.message === "repository_job_cancelled") return;
      if (tickPromise) await tickPromise;

      // Rate-limited: delay the job and free the worker slot
      const isRateDelay = error instanceof RateLimitDelayError;
      const isRateError = !isRateDelay && error instanceof Error &&
        (error.message === "github_rate_limit_exceeded" || error.message.includes("rate limit"));
      if (isRateDelay || isRateError) {
        const resetAt = isRateDelay
          ? (error as RateLimitDelayError).resetAt
          : Date.now() + 60_000; // fallback: retry in 1 min
        const delaySec = Math.ceil(Math.max(0, resetAt - Date.now()) / 1000);
        logger.info("rate-limited, delaying job", {
          repoId: job.data.repoId,
          delaySec,
          resetAt: new Date(resetAt).toISOString(),
        });
        await setRedisGateFromWorker(tokenKey, resetAt);
        await repo.updateStatus(
          RepositoryStatus.QUEUE,
          `rate_limited:${resetAt}`
        );
        await job.moveToDelayed(resetAt);
        throw new DelayedError();
      }

      updateProgress({ status: "error" });
      if (error instanceof Error) {
        await repo.updateStatus(RepositoryStatus.ERROR, error.message);
      } else if (typeof error === "string") {
        await repo.updateStatus(RepositoryStatus.ERROR, error);
      }
      throw error;
    }
  } catch (error: unknown) {
    clearInterval(statusInterval);
    if (error instanceof Error && error.message === "repository_job_cancelled") return;
    if (tickPromise) {
      try {
        await tickPromise;
      } catch { /* ignored */ }
    }
    if (error instanceof DelayedError || (error instanceof Error && error.name === "DelayedError")) {
      throw error;
    }
    await notifyOwnerAccessProblem(repo.owner.id, error, { kind: "repository", id: String(repo.model._id) });
    const expected = error instanceof Error && isExpectedDownloadFailure(error.message);
    logger[expected ? "warn" : "error"]("finished with error", {
      ...serializeError(error),
      repoId: job.data.repoId,
      url: `/api/repo/${job.data.repoId}`,
    });
    try {
      await repo.updateStatus(
        RepositoryStatus.ERROR,
        error instanceof Error ? error.message : String(error)
      );
    } catch (persistError) {
      logger.error("failed to persist ERROR status", {
        ...serializeError(persistError),
        repoId: job.data.repoId,
        url: `/api/repo/${job.data.repoId}`,
      });
    }
    // Permanent for this attempt, not for the repository: owner refresh
    // performs admission again after capacity, the plan or access changes.
    // Retrying two seconds later fails the same way.
    if (expected) throw new UnrecoverableError((error as Error).message);
    throw error;
  } finally {
    clearInterval(statusInterval);
  }
});
