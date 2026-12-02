import { logMemory } from "../core/log-memory";
import { randomUUID } from "crypto";
import { SandboxedJob } from "bullmq";
import { logContext, validProjectId, validTraceId, validUserId } from "../core/log-context";
import { createLogger, reportOutputDrops } from "../core/logger";
import type { RepoJobData } from "./index";
import { installExternalRequestLogging } from "../core/external-request-logging";
import { isExpectedDownloadFailure } from "../core/repository-failure-status";
const logger = createLogger("queue");
export function loggedJob(queue: "download" | "remove" | "cache", work: (job: SandboxedJob<RepoJobData, void>) => Promise<void>) {
  // Sandboxed processors run in their own process.
  installExternalRequestLogging();
  return (job: SandboxedJob<RepoJobData, void>) => logContext.run({
    service: "worker", jobId: validTraceId(job.data.logJobId) ? job.data.logJobId : randomUUID(),
    requestId: validTraceId(job.data.requestId) ? job.data.requestId : undefined,
    attempt: job.attemptsMade + 1,
    // Owner _id is stamped at enqueue time (jobTrace); no lookup per job.
    ...(validProjectId(job.data.repoId) ? { repoId: job.data.repoId } : {}),
    ...(validUserId(job.data.ownerId) ? { userId: job.data.ownerId } : {}),
  }, async () => {
    logger.info("job started", { queue });
    const started = Date.now();
    const heartbeat = setInterval(() => {
      void logMemory().then(memory => reportOutputDrops(drops => logger.info("process heartbeat", { queue, ...memory, uptime: process.uptime(), ...drops })));
    }, 30000); heartbeat.unref();
    try {
      await work(job);
      reportOutputDrops(drops => logger.info("job completed", { queue, ms: Date.now() - started, ...drops }));
    } catch (error) {
      const delayed = error instanceof Error && ["DelayedError", "RateLimitDelayError"].includes(error.name);
      // Owner access or quota: the job gives up on purpose (UnrecoverableError).
      const givenUp = error instanceof Error && (error.name === "UnrecoverableError" || isExpectedDownloadFailure(error.message));
      reportOutputDrops(drops => logger[delayed ? "info" : givenUp ? "warn" : "error"]("job failed", { queue, ms: Date.now() - started, ...drops }));
      throw error;
    } finally { clearInterval(heartbeat); }
  });
}
