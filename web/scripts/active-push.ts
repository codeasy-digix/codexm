import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { ownerServicePush } from "../server/push.ts";

export function activePush(codexmBinary: string) {
  const status = JSON.parse(execFileSync(codexmBinary, ["web", "status"], {
    encoding: "utf8", timeout: 3000, maxBuffer: 16 * 1024, stdio: ["ignore", "pipe", "ignore"],
  })) as { running?: boolean; state?: string; url?: string };
  if (!status.running || typeof status.state !== "string" || !isAbsolute(status.state) || typeof status.url !== "string") {
    throw new Error("Active CodexM web instance unavailable");
  }
  return ownerServicePush(status.state, status.url);
}
