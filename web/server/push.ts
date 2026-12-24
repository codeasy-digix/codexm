import { createHash, ECDH, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateVAPIDKeys, sendNotification, type PushSubscription, type RequestOptions, type VapidKeys } from "web-push";
import { LocalAuth, LoginError } from "./auth.ts";

export type ChatCompletion = { thread: string; turn: string; at: number; title?: string; preview?: string };
type PushMessage = { url: string; title: string; body?: string; test?: boolean; tag?: string; operational?: boolean };
type Device = { subscription: PushSubscription; scope: string; owner: string; since: number; routedClicks?: true };
type RetiredDevice = "expired" | "disabled";
type State = { devices: Record<string, Device>; sent: Record<string, number>; retired?: Record<string, RetiredDevice> };
type Deliver = (subscription: PushSubscription, payload: string, options: RequestOptions) => Promise<unknown>;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Cover a short restart while allowing for the native read's five-minute limit.
const lookback = 4 * 60_000 + 30_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function notificationText(value: string, limit: number) {
  const text = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("").trimEnd() + "…" : text;
}

function notificationBody(preview?: string) {
  if (typeof preview !== "string") return undefined;
  let fence = "";
  const lines: string[] = [];
  for (const line of preview.split(/\r?\n/)) {
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
    } else if (marker) {
      fence = marker[1];
    } else {
      lines.push(line.replace(/^[ \t]*(?:#{1,6}|>|[-+*]|\d+\.)[ \t]+/, ""));
    }
  }
  const plain = lines.join(" ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)(.+?)\1/g, "$2");
  return notificationText(plain, 340) || undefined;
}

// Only browser push providers are destinations. Neither an authenticated
// caller nor a locally restored subscription can turn the server into a proxy.
export function pushEndpoint(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || url.search) return null;
    if (!/^\/[A-Za-z0-9_./=:%-]+$/.test(url.pathname)) return null;
    const chrome = url.hostname === "fcm.googleapis.com" && /^\/(?:fcm\/send|wp)\/.+/.test(url.pathname);
    const apple = /^(?:[a-z0-9-]+\.)+push\.apple\.com$/.test(url.hostname);
    return chrome || apple ? url.href : null;
  } catch { return null; }
}

function validKey(value: unknown, size: number): value is string {
  if (typeof value !== "string" || value.length > 88 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === size && decoded.toString("base64url") === value.replace(/=+$/, "");
}

function readSubscription(value: unknown): PushSubscription | null {
  if (!value || typeof value !== "object") return null;
  const { endpoint, keys } = value as Partial<PushSubscription>;
  const destination = pushEndpoint(endpoint);
  if (!destination || !validKey(keys?.p256dh, 65) || !validKey(keys?.auth, 16)) return null;
  try { ECDH.convertKey(keys.p256dh, "prime256v1", "base64url"); }
  catch { return null; }
  return { endpoint: destination, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

export function privateJSON<T>(filename: string, missing: () => T): T {
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 256 * 1024) throw new Error("invalid push state file");
    return JSON.parse(readFileSync(filename, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing();
    throw error;
  }
}

export function savePrivate(filename: string, value: unknown) {
  const staged = `${filename}.${randomUUID()}.next`;
  try {
    writeFileSync(staged, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
    renameSync(staged, filename);
  } finally { rmSync(staged, { force: true }); }
}

function sendPush(
  subscription: PushSubscription, payload: PushMessage, origin: string, keys: VapidKeys, deliver: Deliver, routedClicks = false,
) {
  const { url, title, body, tag } = payload;
  const navigate = new URL(url, origin);
  // Chat clicks must supersede last-chat restoration, including cold starts.
  // Operational alerts keep their root route and open the web workspace.
  if (!payload.operational) navigate.searchParams.set("push", "1");
  const data = {
    url, title, tag,
    web_push: 8030, mutable: url !== "/" && routedClicks,
    notification: {
      title, body, tag, data: { url },
      navigate: navigate.href,
      icon: new URL("/icons/icon-192.png", origin).href,
    },
  };
  const subject = origin.startsWith("https:") ? origin : "mailto:support@digix.kr";
  return deliver(subscription, JSON.stringify(data), {
    vapidDetails: { subject, ...keys },
    contentEncoding: "aes128gcm", TTL: payload.test ? 120 : payload.operational ? 900 : 86_400, timeout: 8000,
    urgency: payload.operational && !payload.test ? "high" : "normal", topic: tag,
  });
}

export function ownerServicePush(dir: string, origin: string, deliver: Deliver = sendNotification) {
  if (!origin.startsWith("https:")) throw new Error("Service alerts require an authenticated HTTPS CodexM host");
  function recipients() {
    const scope = new LocalAuth(dir, origin, Date.now, false).notificationScope();
    const keys = privateJSON<VapidKeys | null>(join(dir, "push-vapid.json"), () => null);
    if (!keys || !validKey(keys.publicKey, 65) || !validKey(keys.privateKey, 32)) {
      throw new Error("CodexM push credentials unavailable");
    }
    const { devices } = privateJSON<State>(join(dir, "push-devices.json"), () => ({ devices: {}, sent: {} }));
    const subscriptions = Object.values(devices).slice(0, 32)
      .filter(device => device?.scope === scope)
      .map(device => readSubscription(device.subscription))
      .filter((subscription): subscription is PushSubscription => subscription !== null);
    return { keys, subscriptions };
  }
  return {
    deviceCount: () => recipients().subscriptions.length,
    async send(payload: Omit<PushMessage, "url" | "operational">) {
      const { keys, subscriptions } = recipients();
      const results = await Promise.allSettled(subscriptions.map(subscription =>
        sendPush(subscription, { ...payload, url: "/", operational: true }, origin, keys, deliver)));
      return { devices: subscriptions.length, accepted: results.filter(result => result.status === "fulfilled").length };
    },
  };
}

export class ChatPush {
  private readonly stateFile: string;
  private readonly keys: VapidKeys;
  private state: State;
  private polling = false;
  private tests = new Map<string, number>();

  constructor(
    dir: string,
    private readonly origin: string,
    private readonly currentScope: () => string,
    private readonly completions: (after: number) => Promise<ChatCompletion[]>,
    private readonly deliver: Deliver = sendNotification,
    private readonly now = Date.now,
  ) {
    this.stateFile = join(dir, "push-devices.json");
    this.state = privateJSON<State>(this.stateFile, () => ({ devices: {}, sent: {} }));
    if (!this.state.devices || !this.state.sent) throw new Error("invalid push subscription state");
    const keyFile = join(dir, "push-vapid.json");
    this.keys = privateJSON(keyFile, () => {
      if (Object.keys(this.state.devices).length) throw new Error("VAPID keys are missing for registered devices");
      const keys = generateVAPIDKeys();
      savePrivate(keyFile, keys);
      return keys;
    });
    if (!validKey(this.keys?.publicKey, 65) || !validKey(this.keys?.privateKey, 32)) throw new Error("invalid VAPID key pair");
  }

  private commit(state: State) {
    savePrivate(this.stateFile, state);
    this.state = state;
  }

  async action(owner: string, value: unknown, lookupTitle?: (thread: string) => Promise<string | undefined>) {
    if (!value || typeof value !== "object") throw new LoginError("알림 요청을 확인해 주세요.", 400);
    const input = value as { action?: unknown; endpoint?: unknown; subscription?: unknown; thread?: unknown;
      applicationServerKey?: unknown; routedClicks?: unknown };
    const scope = this.currentScope();
    const endpoint = pushEndpoint(input.endpoint);
    const id = endpoint ? hash(endpoint) : "";
    const device = this.state.devices[id];
    if (input.action === "status") return { publicKey: this.keys.publicKey, subscribed: device?.scope === scope,
      expired: this.state.retired?.[id] === "expired" };
    if (input.action === "subscribe" || input.action === "restore") {
      const subscription = readSubscription(input.subscription);
      if (!subscription) throw new LoginError("이 기기의 웹 푸시 구독 정보를 확인해 주세요.", 400);
      const key = hash(subscription.endpoint);
      const prior = this.state.devices[key];
      const retired = this.state.retired?.[key];
      if (retired === "expired" || input.applicationServerKey !== undefined &&
        (!validKey(input.applicationServerKey, 65) || input.applicationServerKey.replace(/=+$/, "") !== this.keys.publicKey.replace(/=+$/, ""))) {
        return { subscribed: false, expired: true };
      }
      if (input.action === "restore" && retired === "disabled") return { subscribed: false };
      const routedClicks = input.routedClicks === true || (prior?.scope === scope && prior.routedClicks === true);
      if (prior?.scope === scope && prior.owner === owner &&
          prior.subscription.keys.p256dh === subscription.keys.p256dh && prior.subscription.keys.auth === subscription.keys.auth &&
          (prior.routedClicks === true) === routedClicks) {
        return { subscribed: true };
      }
      const previous = Object.entries(this.state.devices);
      const active = previous.filter(([, item]) => item.scope === scope);
      if (prior?.scope !== scope && active.length >= 32) throw new LoginError("알림 기기 등록 한도에 도달했습니다.", 429);
      // Keep the records belonging to earlier origins or credentials. Only a
      // session authorized under the current scope can reactivate a device.
      const old = previous.filter(([id, item]) => id !== key && item.scope !== scope)
        .sort(([, a], [, b]) => b.since - a.since).slice(0, 32);
      const devices = Object.fromEntries([...old, ...active]);
      devices[key] = { subscription, scope, owner, since: prior?.scope === scope ? prior.since : this.now(),
        ...(routedClicks ? { routedClicks: true } : {}) };
      const remaining = { ...this.state.retired };
      delete remaining[key];
      this.commit({ ...this.state, devices, retired: remaining });
      return { subscribed: true };
    }
    if (input.action === "unsubscribe") {
      if (endpoint && (!device || device.scope === scope)) this.retire([id], "disabled");
      return { subscribed: false };
    }
    if (input.action === "test") {
      const expired = "기기의 푸시 구독이 만료됐습니다. 알림을 다시 켜 주세요.";
      if (this.state.retired?.[id] === "expired") throw new LoginError(expired, 410);
      if (!device || device.scope !== scope) throw new LoginError("이 기기에서 알림을 먼저 켜 주세요.", 400);
      const now = this.now();
      if ((this.tests.get(id) ?? 0) > now - 10_000) throw new LoginError("잠시 뒤에 다시 시험해 주세요.", 429);
      this.tests.set(id, now);
      const thread = typeof input.thread === "string" && uuid.test(input.thread) ? input.thread.toLowerCase() : "";
      const title = thread && lookupTitle ? await lookupTitle(thread).catch(() => undefined) : undefined;
      const result = await this.send(id, device, {
        url: thread ? `/chat/${thread}` : "/",
        title: notificationText(title || "", 96) || "테스트 알림",
        body: thread ? "누르면 이 채팅이 열립니다." : "이 기기에서 완료 알림을 받을 수 있습니다.",
        test: true,
      });
      if (result === "expired") throw new LoginError(expired, 410);
      if (result !== "accepted") {
        throw new LoginError("푸시 서비스에서 테스트 알림 전송을 확인하지 못했습니다. 잠시 뒤 다시 시험해 주세요.", 503);
      }
      return { accepted: true };
    }
    throw new LoginError("지원하지 않는 알림 요청입니다.", 400);
  }

  logout(owner: string | undefined, endpoint: unknown) {
    const address = pushEndpoint(endpoint);
    const id = address ? hash(address) : "";
    const ids = Object.entries(this.state.devices).filter(([key, device]) => key === id || device.owner === owner).map(([key]) => key);
    if (id && !ids.includes(id)) ids.push(id);
    this.retire(ids, "disabled");
  }

  private retire(ids: string[], reason: RetiredDevice) {
    if (!ids.length) return;
    const devices = { ...this.state.devices };
    const retired = new Map(Object.entries(this.state.retired ?? {}));
    for (const id of ids) {
      retired.set(id, retired.get(id) === "expired" ? "expired" : reason);
      delete devices[id];
      this.tests.delete(id);
    }
    this.commit({ ...this.state, devices, retired: Object.fromEntries([...retired].slice(-128)) });
  }

  private async send(id: string, device: Device, payload: PushMessage) {
    const subscription = readSubscription(device.subscription);
    if (!subscription || this.state.devices[id] !== device || this.currentScope() !== device.scope) return "failed";
    try {
      await sendPush(subscription, payload, this.origin, this.keys, this.deliver, device.routedClicks);
      return "accepted";
    } catch (error) {
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (payload.test) console.warn("CodexM push test delivery failed", {
        provider: new URL(subscription.endpoint).hostname, status: typeof status === "number" ? status : "transport",
      });
      if (status !== 404 && status !== 410) return "failed";
      if (this.state.devices[id] === device) this.retire([id], "expired");
      return "expired";
    }
  }

  async poll() {
    if (this.polling || !Object.keys(this.state.devices).length) return;
    this.polling = true;
    try {
      const scope = this.currentScope();
      if (!Object.values(this.state.devices).some(device => device.scope === scope)) return;
      const now = this.now();
      const after = now - lookback;
      const completions = await this.completions(after);
      const sent = Object.fromEntries(Object.entries(this.state.sent).filter(([, at]) => at >= after));
      const deliveries: Array<{ tag: string; chat: ChatCompletion }> = [];
      for (const chat of completions) {
        if (!uuid.test(chat.thread) || !uuid.test(chat.turn) || !Number.isSafeInteger(chat.at) || chat.at < after || chat.at > this.now()) continue;
        const tag = hash(`${chat.thread.toLowerCase()}/${chat.turn.toLowerCase()}`).slice(0, 32);
        if (sent[tag] || !Object.values(this.state.devices).some(device => device.scope === scope && device.since <= chat.at)) continue;
        sent[tag] = chat.at;
        deliveries.push({ tag, chat });
      }
      if (!deliveries.length) return;
      // Checkpoint before transport. An interrupted request has an uncertain
      // outcome, so a restarted worker never sends it again.
      this.commit({ ...this.state, sent });
      for (const { tag, chat } of deliveries) {
        const devices = Object.entries(this.state.devices).filter(([, device]) => device.scope === scope && device.since <= chat.at);
        const payload = {
          url: `/chat/${chat.thread.toLowerCase()}`,
          title: notificationText(chat.title || "", 96) || "작업 완료",
          body: notificationBody(chat.preview),
          tag,
        };
        await Promise.allSettled(devices.map(([id, device]) => this.send(id, device, payload)));
      }
    } finally { this.polling = false; }
  }
}
