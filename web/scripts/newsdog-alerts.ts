import { lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ownerServicePush, privateJSON, savePrivate } from "../server/push";
import { RuntimeAlertInbox, newsdogNotification } from "../server/runtime-alerts";

const minute = 60_000;

function currentPush(webState: string) {
  const status = privateJSON<{ origin?: string }>(join(webState, "ready.json"), () => ({}));
  if (typeof status.origin !== "string") throw new Error("CodexM web origin is unavailable");
  return ownerServicePush(webState, status.origin);
}

async function main() {
  const [, , mode, webState, alertState] = process.argv;
  if (!webState || !alertState || !isAbsolute(webState) || !isAbsolute(alertState)) {
    throw new Error("Expected absolute CodexM and alert state directories");
  }
  const inbox = new RuntimeAlertInbox(webState);
  if (mode === "check") {
    console.log(JSON.stringify({ inbox: true, activeDevices: currentPush(webState).deviceCount() }));
    return;
  }
  if (mode !== "serve") throw new Error("Expected serve or check");

  mkdirSync(alertState, { recursive: true, mode: 0o700 });
  const info = lstatSync(alertState);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
    throw new Error("Alert state directory must be private");
  }
  const stateFile = join(alertState, "sent.json");
  let sent = privateJSON<Record<string, number>>(stateFile, () => ({}));
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  console.log("CodexM Newsdog runtime alert relay started.");
  while (!controller.signal.aborted) {
    try {
      await inbox.drain(async alert => {
        const now = Date.now();
        sent = Object.fromEntries(Object.entries(sent).filter(([, at]) => at > now - 3 * minute));
        const payload = newsdogNotification(alert);
        if (sent[payload.tag] || Object.values(sent).filter(at => at > now - minute).length >= 3) return;
        const push = currentPush(webState);
        if (push.deviceCount() === 0) {
          console.log("CodexM Newsdog alert has no active recipient.");
          return;
        }
        // Record the attempt before sending so restart cannot repeat an uncertain delivery.
        sent[payload.tag] = now;
        savePrivate(stateFile, sent);
        const result = await push.send(payload);
        console.log(JSON.stringify({ alert: "newsdog", ...result }));
      });
    } catch {
      console.error("CodexM Newsdog alert relay could not process the inbox.");
    }
    await delay(5000, undefined, { signal: controller.signal }).catch(() => undefined);
  }
}

void main().catch(() => {
  console.error("CodexM Newsdog alert relay could not start.");
  process.exitCode = 1;
});
