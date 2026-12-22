import { Cron } from "croner";

// Small replacement for node-schedule, whose cron-parser 4 dependency has an
// unpatched advisory. Patterns use the server's local time, like before.
const jobs = new Set<Cron>();
const running = new Set<Promise<unknown>>();

export function scheduleJob(pattern: string, task: () => unknown): Cron {
  const job = new Cron(pattern, () => {
    const run = Promise.resolve().then(task).catch(() => undefined);
    running.add(run);
    void run.finally(() => running.delete(run));
  });
  jobs.add(job);
  return job;
}

/** Stops future runs and waits for the ones already in progress. */
export async function gracefulShutdown(): Promise<void> {
  for (const job of jobs) job.stop();
  jobs.clear();
  await Promise.all([...running]);
}
