import type { Server } from "http";
import { createLogger, serializeError } from "./logger";

const logger = createLogger("process");

type Step = { name: string; run: () => unknown };
const steps: Step[] = [];
let stopping: Promise<void> | undefined;

/** Registers cleanup run on SIGTERM/SIGINT, in registration order. */
export function onShutdown(name: string, run: () => unknown) {
  steps.push({ name, run });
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

/**
 * Runs the registered steps and exits. Docker sends SIGTERM and kills the
 * container after its stop timeout (30 s in deploy.sh); without a handler the
 * process waits out that whole timeout, so exit well before it.
 */
export function shutdown(signal: string, timeoutMs = 20_000): Promise<void> {
  if (stopping) return stopping;
  const started = Date.now();
  logger.info("shutdown started", { reason: signal });
  const deadline = setTimeout(() => {
    logger.warn("shutdown timed out", { reason: signal, ms: Date.now() - started });
    process.exit(1);
  }, timeoutMs);
  deadline.unref();
  stopping = (async () => {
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

export function installShutdownHandlers(timeoutMs?: number) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void shutdown(signal, timeoutMs));
  }
}
