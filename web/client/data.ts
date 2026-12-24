import { Meteor } from "meteor/meteor";
import { Accounts } from "meteor/accounts-base";
import { Tracker } from "meteor/tracker";
import { useSyncExternalStore } from "react";
import type { Data } from "../imports/contracts/types";
import type { ChatSettings } from "../imports/contracts/chat-settings";
import type { MemberAppearance } from "../imports/contracts/web";
import { forgetBrowserHistory } from "../imports/ui/browser-history";
import { currentSubscription, restoreCurrentPushSubscription } from "./push";
export const queueDraftKeyPrefix = "codexm.queueDraft.";
type AccessStatus = "checking" | "authenticated" | "anonymous" | "unavailable";
Accounts.config({ forbidClientAccountCreation: true, useHttpOnlyCookies: true } as any);
type WebIdentity = { principal: string; admin: boolean; historyScope: string; assignedThread?: string; memberSkills?: boolean };
let state: Data = {};
let access: WebIdentity & { status: AccessStatus; message: string; password: boolean; online: boolean } =
  { status: "checking", message: "", password: true, online: false, principal: "", admin: false, historyScope: "" };
const listeners = new Set<() => void>(),
  authListeners = new Set<() => void>();
const documents = new Map<string, Data>();
let viewChanged = false;
(Meteor as any).connection.registerStoreClient("codexm_view", {
  beginUpdate(count: number, reset: boolean) {
    viewChanged = reset || count > 0;
    if (reset) documents.clear();
  },
  update(message: Data) {
    if (message.msg === "removed") documents.delete(message.id);
    else
      documents.set(message.id, {
        ...documents.get(message.id),
        ...message.fields,
      });
  },
  endUpdate() {
    if (!viewChanged) return;
    const next = documents.get("state");
    const defaults = documents.get("chat-defaults");
    if (!next && !defaults && access.status === "authenticated") return;
    const previous = access.status === "authenticated" ? state : {};
    state = {
      ...(next ?? previous),
      chatDefaults: defaults?.values ?? previous.chatDefaults,
      chatDefaultsError: defaults?.error ?? "",
    };
    for (const listener of listeners) listener();
  },
  saveOriginals() {},
  retrieveOriginals() {
    return new Map();
  },
});
const historyListeners = new Map<string, { changed: () => void; appearance: (patch: Partial<MemberAppearance>) => void }>();
(Meteor as any).connection.registerStoreClient("codexm_history_watch", {
  update(message: Data) {
    const listener = historyListeners.get(message.id);
    if (!listener || (message.msg !== "added" && message.msg !== "changed")) return;
    const { colors, legacy, sequence } = message.fields ?? {};
    if (colors || legacy) listener.appearance({ colors, legacy });
    if (message.msg === "changed" && sequence !== undefined) listener.changed();
  },
  saveOriginals() {},
  retrieveOriginals() { return new Map(); },
});
export function watchChatHistory(thread: string, changed: () => void, appearance: (patch: Partial<MemberAppearance>) => void) {
  const listener = { changed, appearance };
  historyListeners.set(thread, listener);
  const subscription = Meteor.subscribe("codexm.chatChanges", thread, {
    onStop(error: unknown) { if (error && historyListeners.get(thread) === listener) changed(); },
  });
  return () => {
    if (historyListeners.get(thread) === listener) historyListeners.delete(thread);
    subscription.stop();
  };
}

const chatSettingsListeners = new Map<string, (values: ChatSettings) => void>();
(Meteor as any).connection.registerStoreClient("codexm_chat_settings", {
  update(message: Data) {
    if (message.msg === "added" || message.msg === "changed") {
      chatSettingsListeners.get(message.id)?.(message.fields.values);
    }
  },
  saveOriginals() {},
  retrieveOriginals() { return new Map(); },
});
export function watchChatSettings(principal: string, thread: string, changed: (values: ChatSettings) => void, failed: () => void) {
  const id = `${principal}:${thread}`;
  chatSettingsListeners.set(id, changed);
  const subscription = Meteor.subscribe("codexm.chatSettings", thread, {
    onStop(error: unknown) { if (error && chatSettingsListeners.get(id) === changed) failed(); },
  });
  return () => {
    if (chatSettingsListeners.get(id) === changed) chatSettingsListeners.delete(id);
    subscription.stop();
  };
}

export const useStateData = () =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    () => state,
  );
export const useAccess = () =>
  useSyncExternalStore(
    (cb) => {
      authListeners.add(cb);
      return () => {
        authListeners.delete(cb);
      };
    },
    () => access,
  );
function setAccess(status: AccessStatus, message = "", password = access.password, online = status === "authenticated",
  session: WebIdentity = access) {
  access = { status, message, password, online,
    principal: status === "authenticated" ? session.principal : "", admin: status === "authenticated" && session.admin,
    historyScope: status === "authenticated" ? session.historyScope : "" };
  if (status === "authenticated" && session.assignedThread) access.assignedThread = session.assignedThread;
  for (const listener of authListeners) listener();
}
export function connectionAvailable() {
  return access.online && Meteor.status().connected;
}
export function method<T = any>(name: string, args: any[]): Promise<T> {
  if (name !== "codexm.authenticate" && !connectionAvailable())
    return Promise.reject(Object.assign(new Error("서버 연결이 복구되면 다시 시도해 주세요."), { code: "connection_recovering" }));
  return new Promise((resolve, reject) =>
    Meteor.apply(name, args, { noRetry: true }, (error: any, result: any) =>
      error ? reject(error) : resolve(result),
    ),
  );
}
export async function call<T = any>(
  name: string,
  params: Data = {},
  operation = "",
): Promise<T> {
  return method("codexm.call", [name, params, operation]);
}
export function mutationUnconfirmed(error: unknown) {
  const failure = error as { error?: string; code?: string; message?: string } | null;
  const code = failure?.error || failure?.code;
  if (code === "input_not_sent") return false;
  if (code === "outcome_unknown" || code === "invocation-failed") return true;
  return /outcome|incomplete receipt|확인하지 못|대기 시간이 초과|연결이 끊|unknown|timed out|deadline|EOF|disconnected|invocation-failed/i.test(failure?.message ?? String(error));
}
let subscription: Meteor.SubscriptionHandle | undefined;
let authEpoch = 0;
let checking: Promise<void> | undefined;
type TicketReply = { ticket?: string; principal?: string; admin?: boolean; historyScope?: string; assignedThread?: string; memberSkills?: boolean; password?: boolean; error?: string };
let ticketCheck: { startedAt: number; result: Promise<TicketReply | null> } | undefined;
let authRetry: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 1000;
const renewalInterval = 24 * 60 * 60 * 1000;
let renewAt = 0;
let renewing = false;

function resetConnection() {
  authEpoch++;
  checking = undefined;
  ticketCheck = undefined;
  clearTimeout(authRetry);
  retryDelay = 1000;
  renewAt = 0;
  subscription?.stop();
  subscription = undefined;
}

function clearView() {
  documents.clear();
  state = {};
  for (const listener of listeners) listener();
}

function connecting() {
  if (access.status === "authenticated") setAccess("authenticated", "서버 연결을 복구하는 중…", access.password, false);
  else if (access.status !== "anonymous") setAccess("checking");
}

function retryAuthentication(epoch: number, message: string) {
  if (epoch !== authEpoch || !Meteor.status().connected) return;
  if (access.status === "authenticated") connecting();
  else setAccess("unavailable", message);
  clearTimeout(authRetry);
  authRetry = setTimeout(() => { if (epoch === authEpoch) void authenticate(); }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 15_000);
}

export function reconnect() {
  if (!Meteor.status().connected) { Meteor.reconnect(); return; }
  if (!access.online && access.status !== "anonymous") void authenticate();
  else void renewVisibleSession();
}

function authPost(endpoint: string, data: Record<string, string> = {}) {
  return fetch(`/auth/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(12_000),
  });
}

async function readLoginMode(epoch: number) {
  try {
    const mode = await fetch("/auth/mode", { signal: AbortSignal.timeout(12_000) });
    if (!mode.ok) return;
    const { password } = await mode.json();
    if (epoch === authEpoch && access.status === "anonymous") setAccess("anonymous", access.message, password !== false);
  } catch { /* Keep the login form available while the settings endpoint recovers. */ }
}

function checkTicket(message?: string) {
  // The server issues a 30-second, single-use ticket. A long socket wait
  // needs a fresh one even if the HTTP request has already succeeded.
  if (ticketCheck && Date.now() - ticketCheck.startedAt < 20_000) return ticketCheck.result;
  const epoch = authEpoch;
  const result = (async () => {
    const response = await authPost("ticket");
    const data: TicketReply = await response.json().catch(() => ({}));
    if (epoch !== authEpoch) return null;
    if (response.status === 401) {
      const historyScope = access.historyScope;
      subscription?.stop();
      subscription = undefined;
      clearView();
      setAccess("anonymous", message || "로그인이 필요합니다.", data.password);
      void forgetBrowserHistory(historyScope);
      // Compatibility with older servers that returned the mode separately.
      if (typeof data.password !== "boolean") void readLoginMode(epoch);
      return null;
    }
    if (!response.ok) throw new Error(data.error || "로그인 상태를 확인하지 못했습니다.");
    return data;
  })();
  ticketCheck = { startedAt: Date.now(), result };
  void result.catch(() => { if (ticketCheck?.result === result) ticketCheck = undefined; });
  return result;
}

async function renewVisibleSession() {
  if (document.visibilityState !== "visible" || !connectionAvailable() || renewing || Date.now() < renewAt) return;
  const epoch = authEpoch;
  renewing = true;
  renewAt = Date.now() + 60_000;
  try {
    const response = await authPost("renew");
    if (epoch !== authEpoch) return;
    if (response.ok) renewAt = Date.now() + renewalInterval;
    else if (response.status === 401) void authenticate();
  } catch { /* A temporary HTTP failure leaves the existing DDP session usable. */ }
  finally { renewing = false; }
}

// LocalAuth uses the existing HttpOnly cookie and a one-time DDP ticket.
export function authenticate(message?: string): Promise<void> {
  if (checking) return checking;
  const ticket = checkTicket(message);
  if (!Meteor.status().connected) return Promise.resolve();
  ticketCheck = undefined;
  const epoch = authEpoch;
  clearTimeout(authRetry);
  connecting();
  checking = (async () => {
    try {
      const data = await ticket;
      if (!data || epoch !== authEpoch || !Meteor.status().connected) return;
      if (typeof data.ticket !== "string" || typeof data.principal !== "string") throw new Error("웹 접속 인증을 확인하지 못했습니다.");
      if (Meteor.userId() === data.principal) {
        await method("codexm.authenticate", [data.ticket]);
      } else {
        await new Promise<void>((resolve, reject) => Accounts.callLoginMethod({
          methodArguments: [{ codexmTicket: data.ticket }],
          userCallback: error => error ? reject(error) : resolve(),
        }));
      }
      if (epoch !== authEpoch || !Meteor.status().connected) return;
      subscription?.stop();
      if (access.principal !== data.principal) clearView();
      subscription = Meteor.subscribe("codexm.state", {
        onStop(error: any) {
          if (error) retryAuthentication(epoch, error.reason || error.message);
        },
      });
      retryDelay = 1000;
      renewAt = Date.now() + renewalInterval;
      const historyScope = typeof data.historyScope === "string" && /^[a-f0-9]{64}$/.test(data.historyScope) ? data.historyScope : "";
      if (access.historyScope !== historyScope) void forgetBrowserHistory(access.historyScope);
      setAccess("authenticated", "", access.password, true, { principal: data.principal, admin: data.admin === true,
        historyScope, assignedThread: data.assignedThread, memberSkills: data.memberSkills === true });
      if (data.admin === true) void restoreCurrentPushSubscription().catch(() => {});
    } catch (error) {
      retryAuthentication(epoch, (error as Error).message);
    } finally {
      if (epoch === authEpoch) checking = undefined;
    }
  })();
  return checking;
}

async function openSession(endpoint: "exchange" | "login", input: Record<string, string>) {
  const response = await authPost(endpoint, input);
  if (!response.ok) throw new Error((await response.json()).error);
  // A new cookie must never reuse the result or ticket from the previous one.
  resetConnection();
  setAccess("checking");
}

export async function exchange(token: string) {
  await openSession("exchange", { token });
  await authenticate();
}

export async function login(username: string, password: string) {
  await openSession("login", { username, password });
  await new Promise<void>((resolve, reject) => Meteor.loginWithPassword({ username }, password,
    error => error ? reject(error) : resolve()));
  await authenticate();
}

export async function logout() {
  const pathAtSignOut = location.pathname;
  const historyScope = access.historyScope;
  const subscription = await currentSubscription().catch(() => null);
  const response = await authPost("logout", subscription ? { endpoint: subscription.endpoint } : {});
  if (!response.ok) throw new Error("로그아웃하지 못했습니다.");
  await new Promise<void>((resolve, reject) => Meteor.logout(error => error ? reject(error) : resolve()));
  void subscription?.unsubscribe().catch(() => {});
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(queueDraftKeyPrefix)) sessionStorage.removeItem(key);
    }
  } catch { /* The server already ended this session. */ }
  // Drop the previous user's route unless a new link arrived during sign-out.
  if (location.pathname === pathAtSignOut) history.replaceState(null, "", "/");
  resetConnection();
  clearView();
  setAccess("anonymous", "로그아웃했습니다.");
  void forgetBrowserHistory(historyScope);
  await authenticate("로그아웃했습니다.");
}

async function startAccess() {
  const token = location.hash.slice(1);
  let message: string | undefined;
  if (token) {
    history.replaceState(history.state, "", location.pathname + location.search);
    try {
      await openSession("exchange", { token: decodeURIComponent(token) });
    } catch (error) {
      message = (error as Error).message;
    }
  }
  let wasConnected: boolean | undefined;
  Tracker.autorun(() => {
    const connected = Meteor.status().connected;
    if (connected === wasConnected) return;
    wasConnected = connected;
    if (connected) {
      void authenticate(message);
      message = undefined;
    } else {
      resetConnection();
      connecting();
      if (access.status !== "anonymous") void checkTicket(message);
    }
  });
  window.addEventListener("online", reconnect);
  navigator.serviceWorker?.addEventListener("controllerchange", () => {
    if (access.status === "authenticated" && access.admin) void restoreCurrentPushSubscription().catch(() => {});
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") reconnect();
  });
  setInterval(() => void renewVisibleSession(), 60 * 60_000);
}
Meteor.startup(() => { void startAccess(); });
