const { expect } = require("chai");
const { setTimeout: delay } = require("node:timers/promises");
const schedule = require("../build/core/schedule");

describe("schedule", () => {
  it("runs a seconds pattern and waits for a running task on shutdown", async function () {
    this.timeout(5000);
    let runs = 0, finished = 0;
    schedule.scheduleJob("* * * * * *", async () => { runs++; await delay(300); finished++; });
    while (!runs) await delay(50);
    await schedule.gracefulShutdown();
    expect(finished).to.equal(runs);
    const after = runs;
    await delay(1200);
    expect(runs).to.equal(after);
  });

  it("keeps the schedule alive when a task throws", async function () {
    this.timeout(5000);
    let runs = 0;
    schedule.scheduleJob("* * * * * *", () => { runs++; throw new Error("boom"); });
    while (runs < 2) await delay(50);
    await schedule.gracefulShutdown();
  });
});
