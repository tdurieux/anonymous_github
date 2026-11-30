import { logMemory } from "./log-memory";
import { createLogger, serializeError, reportOutputDrops } from "./logger";
import { installExternalRequestLogging } from "./external-request-logging";
import { monitorEventLoopDelay } from "perf_hooks";
import { activeRequestCount } from "./request-monitoring";

/** Observe fatal errors without overriding Node's default exit behavior. */
export function installFatalErrorLogging(service: "api" | "streamer") {
  const logger = createLogger("process");
  const report = (error: Error, origin: string) => logger.error("process fatal error", {
    ...serializeError(error), code: "process_fatal_error", service, origin,
  });
  logger.info("process started", { service });
  installExternalRequestLogging();
  // A blocked event loop delays every request at once (synchronous regex,
  // JSON of a huge body, GC). Record the worst delay of each interval, and
  // warn when it was long enough for users to notice.
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const heartbeat = setInterval(() => {
    const loopMaxMs = Math.round(loop.max / 1e6), loopP99Ms = Math.round(loop.percentile(99) / 1e6);
    loop.reset();
    if (loopMaxMs >= 1000) logger.warn("event loop blocked", { service, loopMaxMs, loopP99Ms, activeRequests: activeRequestCount() });
    void logMemory().then(memory => reportOutputDrops(drops => logger.info("process heartbeat", {
      service, uptime: process.uptime(), loopMaxMs, loopP99Ms, ...memory, ...drops })));
  }, 30000);
  heartbeat.unref();
  process.on("uncaughtExceptionMonitor", report);
  return () => { clearInterval(heartbeat); loop.disable(); process.removeListener("uncaughtExceptionMonitor", report); };
}
