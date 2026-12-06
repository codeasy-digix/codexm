let worker: Promise<ServiceWorkerRegistration> | undefined;
const windowPushManager = () => (window as Window & { pushManager?: PushManager }).pushManager;

export function pushWorker() {
  worker ??= navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).then(() => navigator.serviceWorker.ready).catch(error => {
    worker = undefined;
    throw error;
  });
  return worker;
}

export function pushSupported() {
  return window.isSecureContext && (Boolean(windowPushManager()) ||
    ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window));
}

if (window.isSecureContext && "serviceWorker" in navigator) void pushWorker().catch(() => {});

export async function currentSubscription() {
  if (!pushSupported()) return null;
  const manager = windowPushManager();
  if (manager) return manager.getSubscription();
  const registration = await navigator.serviceWorker.getRegistration();
  return registration?.pushManager ? registration.pushManager.getSubscription() : null;
}

export async function browserPushManager(): Promise<PushManager> {
  return windowPushManager() ?? (await pushWorker()).pushManager;
}

export type PushRegistration = { subscribed: boolean; expired?: boolean };

export class PushRequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

function unconfirmed(action: string, status?: number) {
  const code = status && status >= 400 ? ` (HTTP ${status})` : "";
  if (action === "test") return `테스트 알림 전송을 확인하지 못했습니다${code}. 기기의 알림을 확인한 뒤 다시 시험해 주세요.`;
  return `알림 서버 응답을 확인하지 못했습니다${code}. 잠시 뒤 다시 시도해 주세요.`;
}

export async function pushAction<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/auth/push", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...params }), redirect: "error", signal: AbortSignal.timeout(16_000),
    });
  } catch {
    throw new PushRequestError(unconfirmed(action));
  }
  const result = response.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")
    ? await response.json().catch(() => null) : null;
  if (!response.ok) throw new PushRequestError(typeof result?.error === "string" ? result.error : unconfirmed(action, response.status), response.status);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new PushRequestError(unconfirmed(action));
  return result as T;
}

async function workerRoutesClicks() {
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  const active = registration?.active;
  if (!active) return false;
  return new Promise<boolean>(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = (confirmed: boolean) => {
      clearTimeout(timer);
      port1.close();
      resolve(confirmed);
    };
    const timer = setTimeout(() => finish(false), 500);
    port1.onmessage = event => finish(event.data === true);
    try { active.postMessage({ type: "codexm:push-routing" }, [port2]); }
    catch { port2.close(); finish(false); }
  });
}

export async function registerPushSubscription(subscription: PushSubscription, action: "subscribe" | "restore") {
  const key = subscription.options?.applicationServerKey;
  const applicationServerKey = key ? btoa(String.fromCharCode(...new Uint8Array(key)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : undefined;
  const routedClicks = await workerRoutesClicks();
  return pushAction<PushRegistration>(action, {
    subscription: subscription.toJSON(), applicationServerKey, ...(routedClicks ? { routedClicks } : {}),
  });
}

export async function restoreCurrentPushSubscription() {
  const subscription = await currentSubscription();
  if (subscription) await registerPushSubscription(subscription, "restore");
}

export function applicationKey(value: string) {
  const key = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(key, character => character.charCodeAt(0));
}
