// Background service: BullMQ workers, schedules and maintenance. It serves no
// user traffic (only /healthcheck), so restarting it never affects visitors:
// queued jobs wait in Redis and interrupted ones are retried.
import { installFatalErrorLogging } from "../core/process-monitoring";
import { config as dotenv } from "dotenv";
dotenv();

import * as express from "express";
import * as schedule from "../core/schedule";
import mongoose from "mongoose";
import config from "../config";
import { connect } from "../server/database";
import { createLogger, serializeError } from "../core/logger";
import { startBillingMaintenance } from "../core/billing/maintenance";
import { startTemporaryStorageMaintenance } from "../core/temporary-storage";
import { startPerformanceMonitoring } from "../core/performance-monitoring";
import { getAnonymizationPoolStats } from "../core/anonymization-pool";
import { closeServer, healthGate, installShutdownHandlers, onShutdown } from "../core/shutdown";
import { closeWorkers, recoverStuckPreparing, recoverStuckRemoving, startWorker } from "../queue";
import {
  conferenceStatusCheck,
  dailyStatsSnapshot,
  repositoryDigestCheck,
  repositoryStatusCheck,
  runRepositoryStatusCheck,
} from "../server/schedule";
import { ensureTodaySnapshot } from "../server/dailyStatsSnapshot";

const logger = createLogger("server");
installFatalErrorLogging("api");

function background(name: string, task: () => Promise<unknown>) {
  task().catch((err) => logger.error(`${name} failed`, serializeError(err)));
}

async function start() {
  startPerformanceMonitoring("api", getAnonymizationPoolStats);
  await connect();
  startWorker({ processJobs: true });
  conferenceStatusCheck();
  repositoryStatusCheck();
  repositoryDigestCheck();
  dailyStatsSnapshot();
  await startBillingMaintenance();
  await startTemporaryStorageMaintenance();

  // Health endpoint only (Docker healthcheck); the worker serves no traffic.
  const server = express()
    .use(healthGate(["/healthcheck"]))
    .use((_req, res) => { res.status(404).json({ status: "not_found" }); })
    .listen(config.PORT);

  // Jobs and schedules stop first; the health endpoint goes last.
  onShutdown("workers and schedules", () => Promise.all([
    closeWorkers(15_000),
    schedule.gracefulShutdown(),
  ]));
  onShutdown("http", () => closeServer(server, 1_000));
  onShutdown("mongodb", () => mongoose.disconnect());
  installShutdownHandlers({ timeoutMs: 25_000 });
  logger.info("server started", { port: config.PORT });

  background("ensureTodaySnapshot", ensureTodaySnapshot);
  background("recoverStuckPreparing", recoverStuckPreparing);
  background("recoverStuckRemoving", recoverStuckRemoving);
  background("initial repository status check", () => runRepositoryStatusCheck());
}

start().catch((error) => {
  logger.error("worker startup failed", serializeError(error));
  process.exit(1);
});
