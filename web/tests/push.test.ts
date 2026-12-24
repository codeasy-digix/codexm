import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { generateRequestDetails, type PushSubscription } from "web-push";
import { ChatPush, ownerServicePush, privateJSON, pushEndpoint, savePrivate, type ChatCompletion } from "../server/push";
import { LocalAuth } from "../server/auth";

const thread = "00000000-0000-4000-8000-000000000001";
const turn = "00000000-0000-4000-8000-000000000002";
const chrome = "https://fcm.googleapis.com/fcm/send/synthetic-endpoint";
const chatName = "배포 검증 채팅";
const origin = "https://codex.example.invalid";
const chatURL = `${origin}/chat/${thread}`;
const body = "배포 완료 채팅 이동을 검증했습니다. 결과 보고서";

function subscription(endpoint = chrome): PushSubscription {
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  return { endpoint, keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}

test("web push only accepts destinations for Chrome or Apple", () => {
  assert.equal(pushEndpoint(chrome), chrome);
  assert.equal(pushEndpoint("https://web.push.apple.com/synthetic-endpoint"), "https://web.push.apple.com/synthetic-endpoint");
  for (const endpoint of ["http://fcm.googleapis.com/fcm/send/x", "https://fcm.googleapis.com.bad.test/fcm/send/x",
    "https://fcm.googleapis.com:9200/fcm/send/x", "https://127.0.0.1/fcm/send/x", "https://fcm.googleapis.com@bad.test/fcm/send/x",
    "https://fcm.googleapis.com/", "https://web.push.apple.com/fake?destination=internal"]) {
    assert.equal(pushEndpoint(endpoint), null);
  }
});

test("service alerts use registered owner devices and respect login rotation", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-service-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const login = join(dir, "login.json");
  const record = { username: "owner", algorithm: "pbkdf2-sha256", iterations: 600000, salt: "a".repeat(64), hash: "b".repeat(64) };
  writeFileSync(login, JSON.stringify(record), { mode: 0o600 });
  const auth = new LocalAuth(dir, origin);
  const chat = new ChatPush(dir, origin, () => auth.notificationScope(), async () => []);
  await chat.action("active-owner", { action: "subscribe", subscription: subscription() });
  const file = join(dir, "push-devices.json");
  const stored = privateJSON<{ devices: Record<string, object>; sent: object }>(file, () => ({ devices: {}, sent: {} }));
  stored.devices.stale = { scope: "old-login", subscription: subscription("https://web.push.apple.com/synthetic-old") };
  savePrivate(file, stored);
  const transport = ownerServicePush(dir, origin, async (device, payload, options) => {
    assert.equal(device.endpoint, chrome);
    assert.equal(options.urgency, "high");
    assert.equal(options.TTL, 900);
    assert.equal(JSON.parse(payload).notification.navigate, origin + "/");
    assert.equal(JSON.parse(payload).notification.body, "추론 작업 실패 (HTTP 503)");
  });
  assert.equal(transport.deviceCount(), 1);
  const message = { title: "LLM API 서버 오류", body: "추론 작업 실패 (HTTP 503)" };
  assert.deepEqual(await transport.send(message), { devices: 1, accepted: 1 });
  writeFileSync(login, JSON.stringify({ ...record, hash: "c".repeat(64) }));
  assert.deepEqual(await transport.send(message), { devices: 0, accepted: 0 });
  assert.deepEqual(privateJSON(file, () => null), stored);
});

test("background completion alerts use private stable keys, routing and durable deduplication", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now(), scope = "fixture-credential";
  const completions: ChatCompletion[] = [];
  const received: Array<{
    url: string; title: string; tag?: string; web_push: number; mutable: boolean;
    notification: { title: string; body: string; tag?: string; navigate: string; icon: string; data: { url: string } };
  }> = [];
  const make = () => new ChatPush(dir, origin, () => scope, async () => completions,
    async (device, payload, options) => {
      const request = generateRequestDetails(device, payload, options);
      assert.equal(request.endpoint, chrome);
      assert.equal(request.headers["Content-Encoding"], "aes128gcm");
      assert.ok(request.headers.Authorization.startsWith("vapid"));
      assert.ok(Buffer.isBuffer(request.body) && !request.body.includes(payload));
      received.push(JSON.parse(payload));
    }, () => now);
  let service = make();
  const first = await service.action("browser", { action: "status" });
  assert.equal(statSync(join(dir, "push-vapid.json")).mode & 0o777, 0o600);
  assert.ok("publicKey" in first && first.publicKey);
  assert.ok(!JSON.stringify(first).includes("privateKey"));
  const registered = subscription();
  await service.action("browser", { action: "subscribe", subscription: registered });
  completions.push({ thread, turn: "00000000-0000-4000-8000-000000000003", at: now - 30_000 });
  now += 1_000;
  completions.push({ thread, turn, at: now, title: " 배포\n검증 채팅 ",
    preview: "## 배포 완료\n\n**채팅 이동을 검증했습니다.**\n\n[결과 보고서](/fixture/report.md)\n\n```sh\nfixture-output\n```" });
  await service.poll();
  assert.equal(received.length, 1);
  assert.equal(received[0].url, `/chat/${thread}`);
  assert.equal(received[0].title, chatName);
  assert.equal(received[0].tag?.length, 32);
  assert.equal(received[0].web_push, 8030);
  assert.equal(received[0].mutable, false);
  assert.deepEqual(received[0].notification, {
    title: chatName, body, tag: received[0].tag, data: { url: `/chat/${thread}` },
    navigate: chatURL + "?push=1", icon: `${origin}/icons/icon-192.png`,
  });
  service = make();
  assert.equal((await service.action("another-session", { action: "status", endpoint: chrome })).publicKey, first.publicKey);
  await service.poll();
  assert.equal(received.length, 1, "restarting the web process must not replay completion alerts");
  await service.action("browser", { action: "restore", subscription: registered, routedClicks: true });
  service = make();
  await service.action("browser", { action: "test", endpoint: chrome, thread }, async id => {
    assert.equal(id, thread);
    return chatName;
  });
  assert.equal(received[1].notification.title, chatName);
  assert.equal(received[1].mutable, true);
  assert.equal(received[1].notification.navigate, chatURL + "?push=1");
  assert.equal(received[1].notification.body, "누르면 이 채팅이 열립니다.");
  service.logout("renewed-session", chrome);
  assert.equal((await service.action("browser", { action: "status", endpoint: chrome })).subscribed, false);
  assert.deepEqual(await service.action("browser", { action: "restore", subscription: subscription() }), { subscribed: false });
  await service.action("new-device", { action: "subscribe", subscription: subscription() });
  const beforeScopeChange = readFileSync(join(dir, "push-devices.json"), "utf8");
  scope = "changed-password";
  now += 1_000;
  completions.push({ thread, turn: "00000000-0000-4000-8000-000000000004", at: now });
  await service.poll();
  assert.equal(received.length, 2, "changing the credential revokes earlier devices");
  assert.equal(readFileSync(join(dir, "push-devices.json"), "utf8"), beforeScopeChange,
    "a different origin or credential scope must not erase the previous device");
  scope = "fixture-credential";
  assert.equal((await make().action("new-device", { action: "status", endpoint: chrome })).subscribed, true);
});

test("existing browser enrollment repairs missing registration and expires only after a permanent provider rejection", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-push-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "push-vapid.json");
  const state = join(dir, "push-devices.json");
  const apple = "https://web.push.apple.com/synthetic-recovery";
  const saved = subscription(apple);
  let now = Date.now(), providerStatus = 503;
  const start = () => new ChatPush(dir, origin, () => "fixture-scope", async () => [],
    async () => { throw Object.assign(new Error("fixture rejection"), { statusCode: providerStatus }); }, () => now);
  let service = start();
  const initial = await service.action("browser", { action: "status" });
  const keys = readFileSync(keyFile);
  await service.action("browser", { action: "subscribe", subscription: saved });
  rmSync(state);
  service = start();
  assert.equal((await service.action("browser", { action: "status", endpoint: apple })).subscribed, false);
  assert.deepEqual(await service.action("browser", { action: "restore", subscription: saved, applicationServerKey: initial.publicKey }), { subscribed: true });
  const restored = readFileSync(state);
  assert.deepEqual(await service.action("browser", { action: "restore", subscription: saved }), { subscribed: true });
  assert.deepEqual(readFileSync(state), restored);
  assert.deepEqual(readFileSync(keyFile), keys);
  assert.deepEqual(await service.action("browser", { action: "restore", subscription: saved,
    applicationServerKey: subscription().keys.p256dh }), { subscribed: false, expired: true });
  await assert.rejects(service.action("browser", { action: "test", endpoint: apple }), { status: 503 });
  assert.equal((await service.action("browser", { action: "status", endpoint: apple })).subscribed, true);

  providerStatus = 410;
  now += 11_000;
  await assert.rejects(service.action("browser", { action: "test", endpoint: apple }), { status: 410 });
  service = start();
  assert.equal((await service.action("browser", { action: "status", endpoint: apple })).expired, true);
  assert.deepEqual(await service.action("browser", { action: "restore", subscription: saved }), { subscribed: false, expired: true });
  const renewed = subscription(apple + "-renewed");
  await service.action("browser", { action: "subscribe", subscription: renewed });
  const beforeKeyLoss = readFileSync(state);
  rmSync(keyFile);
  assert.throws(start, /VAPID keys are missing/);
  assert.deepEqual(readFileSync(state), beforeKeyLoss);
});

test("installed worker displays an alert and opens the selected chat", async () => {
  const callbacks = new Map<string, (event: any) => void>();
  let notification: any, opened = "";
  let windows: unknown[] = [];
  const self = {
    location: { origin },
    addEventListener: (name: string, callback: (event: any) => void) => callbacks.set(name, callback),
    registration: { showNotification: async (title: string, data: any) => { notification = { title, ...data }; } },
    clients: { matchAll: async () => windows, openWindow: async (url: string) => { opened = url; } },
  };
  runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), {
    self, URL, MessageChannel, setTimeout, clearTimeout, crypto: { randomUUID },
  });
  const dispatch = async (name: string, event: object) => {
    let done: Promise<unknown> | undefined;
    callbacks.get(name)!({ ...event, waitUntil: (promise: Promise<unknown>) => { done = promise; } });
    await done;
  };
  await dispatch("push", { data: { json: () => ({
    web_push: 8030, notification: { navigate: chatURL, title: chatName, body },
  }) } });
  assert.equal(notification.title, chatName);
  assert.equal(notification.icon, "/icons/icon-192.png");
  assert.equal(notification.body, body);
  await dispatch("notificationclick", { notification: { ...notification, close() {} } });
  const openedPath = () => new URL(opened).pathname;
  assert.equal(openedPath(), `/chat/${thread}`);
  assert.ok(new URL(opened).searchParams.has("push"));
  await dispatch("notificationclick", { notification: { data: { url: "//other.example.invalid" }, close() {} } });
  assert.equal(openedPath(), "/");
  assert.ok(new URL(opened).searchParams.has("push"));

  // Some browsers report the initially loaded URL even after the SPA changes
  // chats. Ask the page to select the chat even when it appears to match.
  opened = "";
  let path = "";
  const existing = {
    url: chatURL,
    focus: async () => existing,
    postMessage(message: { type: string; path: string }, [port]: [MessagePort]) {
      assert.equal(message.type, "codexm:notification");
      path = message.path;
      port.postMessage(true);
      port.close();
    },
  };
  windows = [existing];
  await dispatch("notificationclick", { notification: { ...notification, close() {} } });
  assert.equal(path, `/chat/${thread}`);
  assert.equal(opened, "");
  const olderApp = {
    url: chatURL,
    focus: async () => olderApp,
    navigate: async (value: string) => {
      assert.equal(new URL(value).pathname, `/chat/${thread}`);
      assert.ok(new URL(value).searchParams.has("push"));
      return olderApp; // The OS reports the old path, even after navigation was requested.
    },
  };
  windows = [olderApp];
  await dispatch("notificationclick", { notification: { ...notification, close() {} } });
  assert.equal(openedPath(), `/chat/${thread}`);

  await dispatch("push", { data: { json: () => ({ url: `/chat/${thread}` }) } });
  assert.equal(notification.title, "작업 완료");
  assert.equal(notification.data.url, `/chat/${thread}`);

  windows = [];
  const other = "00000000-0000-4000-8000-000000000003";
  const proposed = { title: "다른 채팅", body, navigate: `${origin}/chat/${other}?push=1`, data: { url: `/chat/${other}` } };
  await dispatch("push", { data: null, notification: proposed });
  assert.equal(notification.title, proposed.title);
  assert.equal(notification.data.url, `/chat/${other}`);
  assert.equal(notification.navigate, undefined, "the replacement must dispatch a worker click");
  await dispatch("notificationclick", { notification: { ...notification, close() {} } });
  assert.equal(openedPath(), `/chat/${other}`);
  await dispatch("push", { data: null, notification: { title: "only the browser knows the address", navigate: "" } });
  assert.equal(notification.title, proposed.title, "keep the declarative fallback if its route cannot be read");
  await dispatch("push", { data: null });
  assert.equal(notification.title, proposed.title, "do not replace a browser-owned notification without data");

  let capability = false;
  await dispatch("message", {
    data: { type: "codexm:push-routing" },
    ports: [{ postMessage: (supported: boolean) => { capability = supported; } }],
  });
  assert.equal(capability, true);
});
