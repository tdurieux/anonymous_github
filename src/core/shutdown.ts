import type { Server } from "http";
import type { RequestHandler } from "express";
import { createLogger, serializeError } from "./logger";

const logger = createLogger("process");

type Step = { name: string; run: () => unknown };
const steps: Step[] = [];
let stopping: Promise<void> | undefined;
let draining = false;

/** Registers cleanup run on SIGTERM/SIGINT, in registration order. */
export function onShutdown(name: string, run: () => unknown) {
  steps.push({ name, run });
}

export function isDraining() {
  return draining;
}

/**
 * Answers health checks first, before rate limiting or sessions: Traefik
 * probes every replica each second from one address, and a rate-limited
 * probe would take the replica out of rotation. While draining, health
 * checks answer 503 so Traefik stops routing here, and every response
 * closes its connection so no keep-alive socket outlives the instance.
 */
export function healthGate(healthPaths: string[]): RequestHandler {
  return (req, res, next) => {
    if (draining) res.setHeader("Connection", "close");
    if (!healthPaths.includes(req.path)) return next();
    res.status(draining ? 503 : 200).json({ status: draining ? "draining" : "ok" });
  };
}

/**
 * Stops accepting connections, lets in-flight requests finish for up to
 * `graceMs`, then closes whatever is still open.
 */
export function closeServer(server: Server, graceMs: number) {
  return new Promise<void>((resolve) => {
    // Keep-alive sockets go idle once their request finishes; close them as
    // they do, or server.close() waits for the client to hang up.
    const idle = setInterval(() => server.closeIdleConnections(), 100);
    const force = setTimeout(() => server.closeAllConnections(), graceMs);
    idle.unref();
    force.unref();
    server.close(() => { clearInterval(idle); clearTimeout(force); resolve(); });
    server.closeIdleConnections();
  });
}

export interface ShutdownOptions {
  /** Hard deadline: exit 1 if cleanup has not finished (Docker kills at 30 s). */
  timeoutMs?: number;
  /** Keep serving, with failing health checks, for this long before cleanup. */
  drainMs?: number;
}

/** Runs the registered steps and exits. */
export function shutdown(signal: string, { timeoutMs = 20_000, drainMs = 0 }: ShutdownOptions = {}): Promise<void> {
  if (stopping) return stopping;
  const started = Date.now();
  draining = true;
  logger.info("shutdown started", { reason: signal });
  const deadline = setTimeout(() => {
    logger.warn("shutdown timed out", { reason: signal, ms: Date.now() - started });
    process.exit(1);
  }, timeoutMs);
  deadline.unref();
  stopping = (async () => {
    if (drainMs > 0) await new Promise((resolve) => setTimeout(resolve, drainMs));
    for (const step of steps) {
      try {
        await step.run();
      } catch (error) {
        logger.warn("shutdown step failed", { phase: step.name, ...serializeError(error) });
      }
    }
    clearTimeout(deadline);
    logger.info("shutdown completed", { reason: signal, ms: Date.now() - started });
    process.exit(0);
  })();
  return stopping;
}

export function installShutdownHandlers(options?: ShutdownOptions) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void shutdown(signal, options));
  }
}
