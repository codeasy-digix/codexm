import { activePush } from "./active-push.ts";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient } from "mongodb";
import { privateJSON, savePrivate } from "../server/push.ts";
import {
  collectEventAlerts, eventWindowMs, newAlertState, observeHealth, probeService, retryErrorDbRead,
  type AlertState, type ServiceAlert, type StoredError,
} from "../server/service-alerts.ts";

type Config = { codexmBinary: string; dbUriFile: string; stateDir: string; paperbookUrl: string; llmapiHealthUrl: string };
const sources = /^(?:server\.(?:fatal|promise|meteor|http\.5\d\d)|llm\.(?:providers-exhausted|job\.(?:chat|audio_transcription)\.5\d\d|queue\.(?:worker|recovery)|webhook\.(?:worker|recovery|delivery)))$/;
const intervalMs = 20_000;

function settings(file: string): Config {
  const config = privateJSON<Config>(file, () => { throw new Error("Service alert configuration missing"); });
  for (const key of ["codexmBinary", "dbUriFile", "stateDir"] as const) {
    if (typeof config[key] !== "string" || !isAbsolute(config[key])) throw new Error("Expected absolute service alert paths");
  }
  for (const value of [config.paperbookUrl, config.llmapiHealthUrl]) {
    const target = new URL(value);
    if (target.protocol !== "https:" || target.username || target.password || target.search || target.hash) {
      throw new Error("Expected a public HTTPS health URL");
    }
  }
  return config;
}

function readDbUri(filename: string) {
  const stat = lstatSync(filename);
  if (!stat.isFile() || stat.mode & 0o077 || stat.size < 1 || stat.size > 4096) {
    throw new Error("Private database URI file missing or unreadable");
  }
  return readFileSync(filename, "utf8").trim();
}

async function main() {
  const [, , mode, file] = process.argv;
  if (!file || !["serve", "check", "test"].includes(mode)) throw new Error("Expected serve, check or test and a config file");
  const config = settings(file);
  if (mode === "test") {
    const result = await activePush(config.codexmBinary).send({ title: "[테스트] 서버 오류 알림", body: "Paperbook과 LLM API의 CodexM 푸시 연결을 확인했습니다.", test: true });
    console.log(JSON.stringify({ test: "server-alerts", ...result }));
    if (!result.devices || result.accepted !== result.devices) process.exitCode = 1;
    return;
  }
  const client = new MongoClient(readDbUri(config.dbUriFile), {
    maxPoolSize: 2, serverSelectionTimeoutMS: 3500, connectTimeoutMS: 3000, socketTimeoutMS: 4500,
  });
  const collection = client.db("errors").collection<StoredError>("events");
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  const queryEvents = (activeSince: number, now: number) => collection.find({
    service: { $in: ["paperbook", "llmapi"] }, origin: "server", severity: "error",
    occurredAt: { $gte: new Date(Math.max(activeSince, now - eventWindowMs)), $lte: new Date(now) },
    $or: [{ source: sources }, { type: { $in: [
      "MongoNetworkError", "MongoNetworkTimeoutError", "MongoServerSelectionError",
      "TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError",
    ] } }],
  }, {
    projection: { _id: 0, service: 1, origin: 1, severity: 1, source: 1, occurredAt: 1, type: 1, code: 1, fingerprint: 1 },
    maxTimeMS: 3000, signal: controller.signal,
  }).sort({ occurredAt: -1 }).limit(512).toArray();
  const readEvents = (activeSince: number, now: number) => retryErrorDbRead(async () => {
    // Implicit find() reuses a closed topology if the relay was down at first connect.
    await client.connect();
    controller.signal.throwIfAborted();
    return queryEvents(activeSince, now);
  }, controller.signal);
  try {
    if (mode === "check") {
      const devices = activePush(config.codexmBinary).deviceCount();
      await readEvents(0, Date.now());
      const [paperbook, llmapi] = await Promise.all([
        probeService("paperbook", config.paperbookUrl), probeService("llmapi", config.llmapiHealthUrl),
      ]);
      console.log(JSON.stringify({ devices, errorsDb: true, paperbook, llmapi }));
      if (!devices || !paperbook || !llmapi) process.exitCode = 1;
      return;
    }

    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    const stateFile = join(config.stateDir, "checkpoint.json");
    let fresh = false;
    const state = privateJSON<AlertState>(stateFile, () => { fresh = true; return newAlertState(Date.now()); });
    if (!Number.isFinite(state.activeSince) || !state.events || !state.health) throw new Error("Invalid service alert checkpoint");
    if (fresh) savePrivate(stateFile, state);
    console.log("CodexM service alerts started for Paperbook and LLM API.");
    while (!controller.signal.aborted) {
      const now = Date.now();
      const before = JSON.stringify(state);
      const [paperbook, llmapi, rows] = await Promise.allSettled([
        probeService("paperbook", config.paperbookUrl),
        probeService("llmapi", config.llmapiHealthUrl),
        readEvents(state.activeSince, now),
      ]);
      if (controller.signal.aborted) break;
      const alerts: ServiceAlert[] = [];
      const databaseWasUnhealthy = !!state.health["errors-db"];
      const observedAt = Date.now();
      for (const [target, ok] of [
        ["paperbook", paperbook.status === "fulfilled" && paperbook.value],
        ["llmapi", llmapi.status === "fulfilled" && llmapi.value],
        ["errors-db", rows.status === "fulfilled"],
      ] as const) {
        const alert = observeHealth(state, target, ok, observedAt);
        if (alert) alerts.push(alert);
      }
      if (rows.status === "rejected" && !databaseWasUnhealthy) {
        const error = rows.reason;
        const kind = error instanceof Error && /^Mongo[A-Za-z]+Error$/.test(error.name) ? error.name : "ReadError";
        console.warn(JSON.stringify({ at: new Date(observedAt), target: "errors-db", state: "read_failed", kind }));
      } else if (databaseWasUnhealthy && !state.health["errors-db"]) {
        console.log(JSON.stringify({ at: new Date(observedAt), target: "errors-db", state: "recovered" }));
      }
      if (rows.status === "fulfilled") alerts.push(...collectEventAlerts(rows.value, state, now));
      // Boot can bring up the monitor before the owner's push service.
      let push: ReturnType<typeof activePush> | undefined;
      if (alerts.length) {
        try {
          const candidate = activePush(config.codexmBinary);
          if (candidate.deviceCount()) push = candidate;
        } catch { /* Not ready yet. No delivery attempted. */ }
        if (!push) {
          Object.assign(state, JSON.parse(before));
          console.warn("CodexM push unavailable, deferring service alerts.");
        }
      }
      // Reserve before transport to avoid replay after an ambiguous timeout.
      if (JSON.stringify(state) !== before) savePrivate(stateFile, state);
      if (push) {
        try {
          for (const alert of alerts) {
            const result = await push.send(alert);
            console.log(JSON.stringify({ alert: alert.title, ...result }));
          }
        } catch { console.error("CodexM service alert transport unavailable."); }
      }
      await delay(intervalMs, undefined, { signal: controller.signal }).catch(() => undefined);
    }
  } finally { await client.close(); }
}

void main().catch(() => {
  console.error("CodexM service alerts could not start or persist their checkpoint.");
  process.exitCode = 1;
});
