import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateRequestDetails } from "web-push";
import { LocalAuth } from "../server/auth";
import { ChatPush, ownerServicePush } from "../server/push";
import { RuntimeAlertInbox, newsdogNotification } from "../server/runtime-alerts";

test("Newsdog's private inbox reaches the existing CodexM Web Push sender", async t => {
  const directory = mkdtempSync(join(tmpdir(), "codexm-newsdog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const origin = "https://codexm.example.invalid";
  const now = Date.now();
  writeFileSync(join(directory, "login.json"), JSON.stringify({
    username: "codexm-test", algorithm: "pbkdf2-sha256", iterations: 600000, salt: "a".repeat(64), hash: "b".repeat(64),
  }), { mode: 0o600 });
  const auth = new LocalAuth(directory, origin);
  const device = new ChatPush(directory, origin, () => auth.notificationScope(), async () => []);
  const pairs = createECDH("prime256v1");
  pairs.generateKeys();
  const endpoint = "https://web.push.apple.com/test-subscription";
  await device.action("browser", { action: "subscribe", subscription: {
    endpoint,
    keys: { p256dh: pairs.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  } });
  const sent: any[] = [];
  const push = ownerServicePush(directory, origin, async (subscription, payload, options) => {
    const request = generateRequestDetails(subscription, payload, options);
    assert.equal(request.endpoint, endpoint);
    assert.equal(request.headers.Urgency, "high");
    assert.equal(request.headers["Content-Encoding"], "aes128gcm");
    assert.ok(Buffer.isBuffer(request.body) && !request.body.includes(payload));
    sent.push(JSON.parse(payload));
  });
  const inbox = new RuntimeAlertInbox(directory, () => now);
  const alerts = join(directory, "runtime-alerts");
  const record = { service: "newsdog", kind: "uncaughtException", fingerprint: "a".repeat(64), at: now };
  function put(input: unknown, mode = 0o600, suffix = ".json") {
    const file = join(alerts, randomUUID() + suffix);
    writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
    // Test rejection of a shared file even with a private umask.
    chmodSync(file, mode);
  }
  put(record);
  put({ ...record, kind: "console" });
  put({ ...record, at: now - 600_001 });
  put(record, 0o644);
  put(record, 0o600, ".json.tmp");
  await inbox.drain(async alert => {
    assert.deepEqual(await push.send(newsdogNotification(alert)), { devices: 1, accepted: 1 });
  });
  assert.equal(push.deviceCount(), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].notification.title, "[뉴스독] 주요 서버 오류");
  assert.match(sent[0].notification.body, /서버 프로세스 예외 · 오류 ID a{12}/);
  assert.equal(sent[0].notification.navigate, origin + "/");
  assert.equal(readdirSync(alerts).length, 1);
});
