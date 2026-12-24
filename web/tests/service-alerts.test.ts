import assert from "node:assert/strict";
import test from "node:test";
import { collectEventAlerts, newAlertState, observeHealth, probeService, repeatMs, retryErrorDbRead, type StoredError } from "../server/service-alerts.ts";

const start = Date.UTC(2026, 10, 30);
function event(source: string, detail: Partial<StoredError> = {}): StoredError {
  return { service: "llmapi", origin: "server", severity: "error", source, occurredAt: new Date(start + 1000), ...detail };
}

test("service alerts distinguish operational failures from warnings, browser reports, and policy or validation rejections", () => {
  const filters = [
    event("llm.job.chat.403", { code: "unsafe_request" }),
    event("llm.job.chat.413", { code: "safety_input_too_large" }),
    event("llm.providers-exhausted", { service: "paperbook", code: "safety_input_too_large" }),
    event("server.http.401"),
    event("server.http.404"),
    event("method.bots.dashboard", { code: "not-authorized", type: "TypeError" }),
    event("server.console", { type: "TypeError" }),
    event("server.fatal", { severity: "warning" }),
    event("server.fatal", { origin: "browser" }),
    event("server.fatal", { occurredAt: new Date(start - 1) }),
  ];
  const state = newAlertState(start);
  assert.deepEqual(collectEventAlerts(filters, state, start + 2000), []);
  const failures = [
    event("llm.job.chat.503", { code: "upstream_unavailable", fingerprint: "abc123abc123" }),
    event("server.http.502", { service: "paperbook" }),
    event("llm.queue.recovery"),
  ];
  const alerts = collectEventAlerts(failures, state, start + 2000);
  assert.equal(alerts.length, 3);
  assert.ok(alerts.some(alert => alert.title === "Paperbook 서버 오류" && alert.body.includes("HTTP 502")));
  assert.ok(alerts.some(alert => alert.title === "LLM API 서버 오류" && /503.*upstream_unavailable.*abc123abc123/.test(alert.body)));
  assert.ok(alerts.every(alert => /^[a-f0-9]{32}$/.test(alert.tag || "")));
});

test("the checkpoint coalesces repeat issues and avoids replay after cooldown", () => {
  let state = newAlertState(start);
  const issue = event("server.fatal");
  assert.equal(collectEventAlerts([issue, issue], state, start + 2000).length, 1);
  state = JSON.parse(JSON.stringify(state));
  const repeat = event("server.fatal", { occurredAt: new Date(start + 3000) });
  assert.equal(collectEventAlerts([repeat], state, start + 3200).length, 0);
  assert.equal(collectEventAlerts([issue, repeat], state, start + repeatMs + 4000).length, 0);
  const newIssue = event("server.fatal", { occurredAt: new Date(start + repeatMs + 4100) });
  assert.equal(collectEventAlerts([newIssue], state, start + repeatMs + 5000).length, 1);
});

test("health checks report the third consecutive failure once per outage", async () => {
  const state = newAlertState(start);
  assert.equal(observeHealth(state, "llmapi", false), undefined);
  assert.equal(observeHealth(state, "llmapi", false), undefined);
  assert.equal(observeHealth(state, "llmapi", true), undefined);
  assert.equal(observeHealth(state, "llmapi", false), undefined);
  assert.equal(observeHealth(state, "llmapi", false), undefined);
  assert.equal(observeHealth(state, "llmapi", false)?.title, "LLM API 응답 장애");
  assert.equal(observeHealth(state, "llmapi", false), undefined);
  const url = "https://fixture.example.invalid/";
  assert.equal(await probeService("llmapi", url, async () => Response.json({ service: "llmapi", ok: false })), false);
  assert.equal(await probeService("llmapi", url, async () => Response.json({ service: "llmapi", ok: true })), true);
  assert.equal(await probeService("paperbook", url, async () => new Response("<title>Paperbook</title>")), true);
  assert.equal(await probeService("paperbook", url, async () => new Response("<title>Fallback</title>")), false);
});

test("database alerts tolerate a tunnel reconnect and rearm after stable recovery", () => {
  const state = newAlertState(start);
  const observe = (ok: boolean, seconds: number) => observeHealth(state, "errors-db", ok, start + seconds * 1000);
  for (const seconds of [0, 25, 50, 75]) assert.equal(observe(false, seconds), undefined);
  observe(true, 95);
  assert.equal(Object.hasOwn(state.health, "errors-db"), false);

  for (const seconds of [100, 125, 150, 219]) assert.equal(observe(false, seconds), undefined);
  assert.match(observe(false, 220)?.body ?? "", /Paperbook·LLM API 오류 감시/);
  observe(true, 240);
  observe(true, 260);
  assert.equal(observe(false, 280), undefined);
  assert.equal(state.health["errors-db"]?.notified, true);
  for (const seconds of [300, 320, 340]) observe(true, seconds);
  assert.equal(Object.hasOwn(state.health, "errors-db"), false);
  for (const seconds of [360, 385, 410]) assert.equal(observe(false, seconds), undefined);
  assert.equal(observe(false, 480)?.title, "공용 오류 DB 조회 장애");
});

test("database reads retry transient connection failures once and surface other errors", async () => {
  const signal = new AbortController().signal;
  const disconnected = Object.assign(new Error("fixture disconnect"), { name: "MongoServerSelectionError" });
  let reads = 0, waits = 0;
  const wait = async () => { waits++; };
  assert.equal(await retryErrorDbRead(async () => {
    if (++reads === 1) throw disconnected;
    return "recovered";
  }, signal, wait), "recovered");
  assert.deepEqual([reads, waits], [2, 1]);
  reads = waits = 0;
  await assert.rejects(retryErrorDbRead(async () => { reads++; throw disconnected; }, signal, wait), disconnected);
  assert.deepEqual([reads, waits], [2, 1]);
  reads = waits = 0;
  const denied = Object.assign(new Error("fixture auth error"), { name: "MongoServerError" });
  await assert.rejects(retryErrorDbRead(async () => { reads++; throw denied; }, signal, wait), denied);
  assert.deepEqual([reads, waits], [1, 0]);
});

test("a closed or not yet connected topology retries once unless shutting down", async () => {
  for (const name of ["MongoTopologyClosedError", "MongoNotConnectedError"]) {
    const controller = new AbortController();
    const error = Object.assign(new Error("relay not ready"), { name });
    let reads = 0;
    const read = async () => { if (++reads === 1) throw error; return "ok"; };
    assert.equal(await retryErrorDbRead(read, controller.signal, async () => {}), "ok");
    reads = 0;
    await assert.rejects(retryErrorDbRead(read, controller.signal, async () => controller.abort()), { name: "AbortError" });
    assert.equal(reads, 1);
  }
});
