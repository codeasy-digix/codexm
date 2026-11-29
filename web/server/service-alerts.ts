import { createHash } from "node:crypto";

export type Service = "paperbook" | "llmapi";
export type HealthTarget = Service | "errors-db";
export type StoredError = {
  service: string; origin: string; severity: string; source: string; occurredAt: Date;
  type?: string; code?: string; fingerprint?: string;
};
export type ServiceAlert = { title: string; body: string; tag?: string };
export type AlertState = {
  activeSince: number;
  events: Record<string, { lastEvent: number; lastPush: number }>;
  health: Partial<Record<HealthTarget, { failures: number; notified: boolean }>>;
};

export const serviceNames = { paperbook: "Paperbook", llmapi: "LLM API", "errors-db": "공용 오류 DB" } as const;
export const eventWindowMs = 20 * 60_000;
export const repeatMs = 15 * 60_000;
const time = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const clientCodes = new Set([
  "unsafe_request", "safety_input_too_large", "context_length_exceeded", "input_too_large",
  "invalid_request", "invalid_request_error", "invalid_argument", "not-authorized", "not_authorized",
  "missing_api_key", "invalid_api_key", "unauthorized", "cancelled", "canceled",
]);
const unexpectedTypes = new Set(["TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError"]);
const mongoTypes = new Set(["MongoNetworkError", "MongoNetworkTimeoutError", "MongoServerSelectionError"]);
const runtimeSources = new Set(["server.fatal", "server.promise", "server.meteor"]);
const workerSources = new Set(["llm.queue.worker", "llm.queue.recovery", "llm.webhook.worker", "llm.webhook.recovery"]);
const protocolFailure = /^(?:server\.http|llm\.job\.(?:chat|audio_transcription))\.(5\d\d)$/;
const requestFailure = /^(?:server\.http|llm\.job\.(?:chat|audio_transcription))\.[14]\d\d$/;

export function newAlertState(now: number): AlertState {
  return { activeSince: now, events: {}, health: {} };
}

function incident(event: StoredError): { kind: string; label: string } | undefined {
  if (event.origin !== "server" || event.severity !== "error" ||
      clientCodes.has(event.code ?? "") || requestFailure.test(event.source)) return;
  if (runtimeSources.has(event.source)) return { kind: "runtime", label: "서버의 미처리 예외" };
  const http = protocolFailure.exec(event.source);
  if (http) return {
    kind: event.source.startsWith("server.http.") ? "http" : "inference",
    label: event.source.startsWith("server.http.") ? "HTTP " + http[1] : "추론·전사 작업 실패 (HTTP " + http[1] + ")",
  };
  if (event.source === "llm.providers-exhausted") return { kind: "inference", label: "LLM 제공자 최종 실패" };
  if (workerSources.has(event.source)) return { kind: "worker", label: "백그라운드 작업기 오류" };
  if (event.source === "llm.webhook.delivery") return { kind: "webhook", label: "웹훅 전송 최종 실패" };
  if (mongoTypes.has(event.type ?? "")) return { kind: "database", label: "MongoDB 연결 오류" };
  if (!event.code && /^(?:method|publication)\./.test(event.source) && unexpectedTypes.has(event.type ?? "")) {
    return { kind: "runtime", label: "서버 메서드·구독 예외" };
  }
}

function topic(key: string) {
  return createHash("sha256").update("codexm/service-alert/" + key).digest("hex").slice(0, 32);
}

export function collectEventAlerts(events: StoredError[], state: AlertState, now: number): ServiceAlert[] {
  const latest = new Map<string, { at: number; label: string; service: Service; event: StoredError }>();
  const first = Math.max(state.activeSince, now - eventWindowMs);
  for (const event of events) {
    const { service } = event;
    if (service !== "paperbook" && service !== "llmapi") continue;
    const at = event.occurredAt instanceof Date ? event.occurredAt.getTime() : NaN;
    if (!Number.isFinite(at) || at < first || at > now) continue;
    const match = incident(event);
    if (!match) continue;
    const key = service + "/" + match.kind;
    if (at > (latest.get(key)?.at ?? 0)) latest.set(key, { at, label: match.label, service, event });
  }
  const alerts: ServiceAlert[] = [];
  for (const [key, { at, label, service, event }] of latest) {
    const prior = state.events[key] ?? { lastEvent: 0, lastPush: 0 };
    if (at <= prior.lastEvent) continue;
    const ready = prior.lastPush === 0 || now - prior.lastPush >= repeatMs;
    state.events[key] = { lastEvent: at, lastPush: ready ? now : prior.lastPush };
    if (!ready) continue;
    const code = event.code && /^[a-zA-Z0-9_-]{1,36}$/.test(event.code) ? event.code : undefined;
    const fingerprint = event.fingerprint && /^[a-f0-9]{12}$/.test(event.fingerprint) ? event.fingerprint : undefined;
    alerts.push({
      title: serviceNames[service] + " 서버 오류",
      body: [label, code, time.format(at) + " KST", fingerprint].filter(Boolean).join(" · "),
      tag: topic(key),
    });
  }
  return alerts;
}

export function observeHealth(state: AlertState, target: HealthTarget, ok: boolean): ServiceAlert | undefined {
  if (ok) {
    delete state.health[target];
    return;
  }
  const prior = state.health[target] ?? { failures: 0, notified: false };
  const failures = Math.min(3, prior.failures + 1);
  state.health[target] = { failures, notified: prior.notified || failures === 3 };
  if (failures < 3 || prior.notified) return;
  const database = target === "errors-db";
  return {
    title: serviceNames[target] + (database ? " 조회 장애" : " 응답 장애"),
    body: database ? "CodexM의 오류 DB 조회가 3회 연속 실패했습니다." : "운영 URL 상태 점검이 3회 연속 실패했습니다.",
    tag: topic(target + "/health"),
  };
}

export async function probeService(service: Service, url: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(6000), cache: "no-store" });
    if (response.status !== 200) return false;
    if (service === "paperbook") return /<title>\s*Paperbook\s*<\/title>/i.test(await response.text());
    const value = await response.json() as { ok?: boolean; service?: string };
    return value?.ok === true && value.service === "llmapi";
  } catch { return false; }
}
