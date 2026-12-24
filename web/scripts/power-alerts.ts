import { execFileSync, spawn } from "node:child_process";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { activePush } from "./active-push.ts";
import { notifyUnplugged, powerSource, watchPower } from "./power-source.ts";

const pmset = "/usr/bin/pmset";
const env = { ...process.env, LC_ALL: "C" };
function battery() {
  return execFileSync(pmset, ["-g", "batt"], { env, timeout: 5000, encoding: "utf8" });
}

function serve(binary: string, initial: string) {
  const host = hostname().split(".")[0];
  const monitor = watchPower(async signal => {
    const at = new Date();
    const alert = {
      title: host + " 전원 연결 해제",
      body: "전원 어댑터 연결이 끊겨 배터리로 전환됐습니다.",
      tag: "power-" + at.getTime(),
    };
    console.log(JSON.stringify({ at, source: "Battery" }));
    const sent = await notifyUnplugged(signal, () => activePush(binary).send(alert));
    console.log(JSON.stringify({ at: new Date(), push: sent === undefined ? "cancelled" : sent ? "accepted" : "failed" }));
  });
  void monitor.observe(initial);
  console.log(JSON.stringify({ at: new Date(), watching: powerSource(initial) }));
  const events = spawn(pmset, ["-g", "pslog"], { env, stdio: ["ignore", "pipe", "inherit"] });
  createInterface({ input: events.stdout }).on("line", line => { void monitor.observe(line); });
  // Reconcile after wake even if macOS didn't emit a source-change event.
  const timer = setInterval(() => {
    try { void monitor.observe(battery()); } catch { console.warn("Power source unavailable."); }
  }, 60_000);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    stopping = true;
    monitor.stop();
    events.kill();
  });
  events.once("error", () => console.error("Could not start power event stream."));
  events.once("close", () => {
    clearInterval(timer);
    monitor.stop();
    if (!stopping) process.exitCode = 1; // Let launchd restart the observer.
  });
}

try {
  const [, , mode, binary] = process.argv;
  if (!binary || !isAbsolute(binary) || !["serve", "check"].includes(mode)) throw new Error();
  const initial = battery();
  const source = powerSource(initial);
  if (!source) throw new Error();
  if (mode === "serve") serve(binary, initial);
  else {
    const devices = activePush(binary).deviceCount();
    console.log(JSON.stringify({ source, devices }));
    if (!devices) process.exitCode = 1;
  }
} catch {
  console.error("Could not read the power source or CodexM owner push configuration.");
  process.exitCode = 1;
}
