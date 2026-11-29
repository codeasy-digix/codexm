import assert from "node:assert/strict";
import test from "node:test";
import { collectEventAlerts, newAlertState, observeHealth, probeService, repeatMs, type StoredError } from "../server/service-alerts.ts";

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
