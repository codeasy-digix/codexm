import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const newsdogErrorCategories = {
  request: "서버 요청 처리 실패",
  uncaughtException: "서버 프로세스 예외",
  unhandledrejection: "서버 비동기 작업 실패",
} as const;

export type NewsdogAlert = {
  service: "newsdog";
  kind: keyof typeof newsdogErrorCategories;
  fingerprint: string;
  at: number;
};

const maxAge = 10 * 60_000;

export function newsdogNotification(alert: NewsdogAlert) {
  return {
    title: "[뉴스독] 주요 서버 오류",
    body: newsdogErrorCategories[alert.kind] + " · 오류 ID " + alert.fingerprint.slice(0, 12),
    tag: "nd-" + alert.fingerprint.slice(0, 29),
  };
}

function readAlert(file: string, now: number): NewsdogAlert | null {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 512) return null;
    const value: Partial<NewsdogAlert> = JSON.parse(readFileSync(file, "utf8"));
    if (value?.service !== "newsdog" || !value.kind || !Object.hasOwn(newsdogErrorCategories, value.kind)
      || typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint)
      || typeof value.at !== "number" || !Number.isSafeInteger(value.at) || value.at < now - maxAge || value.at > now) {
      return null;
    }
    return { service: "newsdog", kind: value.kind, fingerprint: value.fingerprint, at: value.at };
  } catch {
    return null;
  }
}

export class RuntimeAlertInbox {
  private readonly directory: string;
  private draining = false;

  constructor(state: string, private readonly now = Date.now) {
    this.directory = join(state, "runtime-alerts");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.directory);
    if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
      throw new Error("Runtime alert inbox must be private");
    }
  }

  async drain(deliver: (alert: NewsdogAlert) => Promise<void>) {
    if (this.draining) return;
    this.draining = true;
    try {
      const entries = readdirSync(this.directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/.test(entry.name))
        .slice(0, 12);
      for (const entry of entries) {
        const file = join(this.directory, entry.name);
        const alert = readAlert(file, this.now());
        unlinkSync(file);
        if (alert) await deliver(alert);
      }
    } finally {
      this.draining = false;
    }
  }
}
