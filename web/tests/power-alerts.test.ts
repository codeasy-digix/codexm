import assert from "node:assert/strict";
import test from "node:test";
import { notifyUnplugged, watchPower } from "../scripts/power-source.ts";

const ac = "Now drawing from 'AC Power'";
const battery = "Now drawing from 'Battery Power'";

test("initial battery, status noise and repeats are silent, AC rearms", async () => {
  let sent = 0;
  const monitor = watchPower(async () => { sent++; });
  for (const line of [battery, battery, ac, ac, "Battery", "InternalBattery-0 100%", battery, battery]) {
    await monitor.observe(line);
  }
  assert.equal(sent, 1);
  await monitor.observe(ac);
  await monitor.observe(battery);
  assert.equal(sent, 2);
});

test("a single unplug survives loss of network and stops at first acceptance", async () => {
  const waits: number[] = [];
  let sent = 0;
  const monitor = watchPower(async signal => {
    assert.equal(await notifyUnplugged(signal, async () => {
      if (++sent === 1) throw new Error("offline");
      return { accepted: sent === 2 ? 0 : 1 };
    }, async ms => { waits.push(ms); }), true);
  });
  await monitor.observe(ac);
  await monitor.observe(battery);
  assert.equal(sent, 3);
  assert.deepEqual(waits, [5000, 30000]);
});

test("restoring AC or stopping cancels retries, permanent outage is bounded", async () => {
  for (const action of ["replug", "stop", "offline"]) {
    let tries = 0;
    const monitor = watchPower(async signal => {
      const result = await notifyUnplugged(signal, async () => {
        tries++;
        return { accepted: 0 };
      }, async () => {
        if (action === "replug") void monitor.observe(ac);
        if (action === "stop") monitor.stop();
      });
      assert.equal(result, action === "offline" ? false : undefined);
    });
    await monitor.observe(ac);
    await monitor.observe(battery);
    assert.equal(tries, action === "offline" ? 31 : 1);
  }
});
