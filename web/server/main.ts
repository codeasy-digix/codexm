import type { IncomingMessage, ServerResponse } from "node:http";
import { Meteor } from "meteor/meteor";
import { WebApp } from "meteor/webapp";
import { join, isAbsolute } from "node:path";
import { mkdirSync, watch, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { LocalAuth, LoginError, webAdmin } from "./auth";
import { MeteorWebAccounts } from "./meteor-accounts";
import { BridgeClient, type BridgeError } from "./bridge";
import { ChatPush } from "./push";
import { ChatHistoryCache } from "./history-cache";
import { searchText } from "../imports/contracts/conversation";
import { searchConversations, transcriptReader } from "./conversation";
import { downloadMarkdown } from "./chat-markdown";
import { CacheDatabase } from "./cache-database";
import { ChatCatalogCache } from "./catalog-cache";
import { deleteArtifacts, serveArtifact } from "./artifacts";
import { serveUpload } from "./uploads";
import { LocalTerminal } from "./local-terminal";
import { WebChatOwnership, assignedChatMethods, webMemberMethods, webThreadMethods } from "./ownership";
import { bridgeContract, chatIdFromPath, chatTitle, type ChatThread } from "../imports/contracts/web";
import { emptyChatSettings, parseChatSettings, parseChatSettingsPatch, type ChatSettings } from "../imports/contracts/chat-settings";
import { readChatDefaults, readThreadSettings, saveChatDefaults, saveIdleAccounts, saveThreadSettings } from "./chat-defaults";
import { isMemberParticipant, memberColorPattern, memberPrincipalPattern, readLegacyMemberAuthors,
  readMemberColors, saveMemberColor } from "./member-appearance";
import { answerPDF, maxAnswerBytes } from "./answer-pdf";
import { HostUsageSampler } from "./host-usage";

const origin = new URL(process.env.ROOT_URL || "http://127.0.0.1:4317").origin;
const state = process.env.CODEXM_WEB_STATE;
if (!state || !isAbsolute(state))
  throw new Error("CODEXM_WEB_STATE is required");
if (process.env.BIND_IP !== "127.0.0.1")
  throw new Error("BIND_IP must be 127.0.0.1");
mkdirSync(state, { recursive: true, mode: 0o700 });
const auth = new LocalAuth(state, origin, Date.now, process.env.CODEXM_WEB_ONLY === "true");
const webAccounts = new MeteorWebAccounts(auth);
const bridge = new BridgeClient(
  process.env.CODEXM_BINARY || "",
  process.env.CODEXM_CONFIG || "",
);
const database = new CacheDatabase(state);
const historyCache = new ChatHistoryCache(database);
const catalogCache = new ChatCatalogCache(database, cursor => bridge.call("web.catalogIndex", { cursor }));
const ownership = new WebChatOwnership(state, () => bridge.call("web.legacyThreads"), {
  owns: thread => catalogCache.isNativeOwner(thread),
  refresh: () => catalogCache.refresh(),
});
const terminal = new LocalTerminal(process.env.CODEXM_WEB_TERMINAL_PTY || "", auth,
  thread => bridge.call("web.thread", { thread_id: thread }), async () => {
    const catalog = await catalogCache.read({ limit: 1 });
    return [...catalog.projects, ...(catalog.otherProjects ?? [])];
  });
const pushes = (() => {
  try {
    return new ChatPush(state, origin, () => auth.notificationScope(), async after => {
      await ownership.ready();
      const completions = await bridge.call("web.completions", { after_ms: after });
      return completions.filter((chat: { thread: string }) => ownership.owns(webAdmin, chat.thread));
    });
  } catch {
    console.error("CodexM push storage or keys could not be loaded");
    return undefined;
  }
})();
const connections = new Map<string, Meteor.Connection>();
const historyChanges = new EventEmitter().setMaxListeners(0);
const chatDefaultsChanges = new EventEmitter().setMaxListeners(0);
const chatSettingsChanges = new EventEmitter().setMaxListeners(0);
const memberColorChanges = new EventEmitter().setMaxListeners(0);
const methods = new Map<string, { mutation: boolean; model: boolean }>();
const internalMethods = new Set(["web.completions", "web.historyVersion", "web.historySources", "web.historyPage",
  "web.dispatchQueued", "web.catalogIndex", "web.accountExclusions", "web.legacyThreads", "web.artifact", "snapshot"]);
const globalWebMethods = new Set(["web.catalog", "web.create", "web.models", "web.usage", "web.usageReset", "web.projectCreate",
  "web.directories", "web.guiQuitPreview", "web.guiQuit", "web.codexmQuitPreview", "web.codexmQuit"]);
const catalogMutations = new Set(["web.pin", "web.move", "web.archive", "web.delete", "web.projectCreate", "web.rename", "web.fork",
  "accounts.remove", "accounts.setDefault"]);
// The bridge bounds sign-in attempts. Keep a matching in-memory record so
// polling the same completed login invalidates the catalog only once.
const catalogLogins = new Set<string>();
let catalogAfterSend: ReturnType<typeof setTimeout> | undefined;
let capabilities: any;
const identity = (id?: string) => {
  try {
    return webAccounts.identity(id || "");
  } catch {
    throw new Meteor.Error(
      "authentication_required",
      "로그인이 필요합니다.",
    );
  }
};
const owner = (id?: string) => identity(id).browser;
const chatNotFound = () => new Meteor.Error("chat_not_found", "채팅을 찾을 수 없습니다.");
const settingsUnavailable = () => new Meteor.Error("settings_unavailable", "채팅 실행 설정을 저장하거나 불러오지 못했습니다.");
function allowsChatSettings(connection: string | undefined, session: ReturnType<typeof identity>, thread: string) {
  const current = identity(connection);
  return current.principal === session.principal && current.browser === session.browser &&
    ownership.owns(session.principal, thread, auth.assignedThread(session.principal));
}

async function chatSettingsSession(connection: string | undefined, thread: string) {
  const session = identity(connection);
  if (typeof thread !== "string" || !thread || chatIdFromPath("/chat/" + thread) !== thread ||
      !await ownership.permits(session.principal, thread, auth.assignedThread(session.principal))) throw chatNotFound();
  return session;
}

async function canAccessThread(session: string, thread: string) {
  try {
    const principal = auth.principal(session);
    return await ownership.permits(principal, thread, auth.assignedThread(principal)) && auth.principal(session) === principal;
  } catch { return false; }
}
function bridgeError(error: unknown) {
  const e = error as BridgeError;
  return new Meteor.Error(e.code || "request_failed", e.message);
}
async function bootstrap() {
  const next = await bridge.call("capabilities");
  if (
    next.protocolVersion !== bridgeContract.protocolVersion ||
    JSON.stringify(next.methods) !== JSON.stringify(bridgeContract.methods)
  )
    throw Object.assign(
      new Error("웹과 Go 연결 계약이 다릅니다. 같은 버전으로 다시 빌드하세요."),
      { code: "version_mismatch" },
    );
  capabilities = next;
  methods.clear();
  for (const method of capabilities.methods) methods.set(method.name, method);
  return capabilities;
}
async function body(req: import("node:http").IncomingMessage, limit = 4096) {
  let text = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    text += chunk;
    if (text.length > limit) throw new Error("request too large");
  }
  return JSON.parse(text);
}
(WebApp as any).rawHandlers.use(
  async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const isAuth = req.url?.startsWith("/auth/");
    const isDDP =
      req.url?.startsWith("/sockjs") || req.url?.startsWith("/websocket");
    if (
      !auth.validRequest(
        req.headers.host,
        req.headers.origin,
        (req.method !== "GET" && req.method !== "HEAD") || !!isDDP,
      )
    ) {
      res.writeHead(403);
      res.end("Origin denied");
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    if (auth.secure) res.setHeader("Strict-Transport-Security", "max-age=86400");
    if (req.url?.startsWith("/_accounts/")) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    }
    if (req.url === "/sw.js") res.setHeader("Cache-Control", "no-cache");
    if (req.url?.startsWith("/artifacts/")) {
      await serveArtifact(req, res, state!, auth, bridge, canAccessThread);
      return;
    }
    if (req.url?.startsWith("/uploads/")) {
      await serveUpload(req, res, state!, auth, canAccessThread);
      return;
    }
    if (!isAuth) {
      next();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/auth/mode" && req.method === "GET") {
      res.end(JSON.stringify({ password: auth.passwordEnabled() }));
      return;
    }
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/json"
    ) {
      res.writeHead(405);
      res.end("{}");
      return;
    }
    try {
      if (req.url === "/auth/login" || req.url === "/auth/exchange") {
        const data = await body(req);
        if (req.url === "/auth/exchange" && typeof data.token !== "string")
          throw new Error("접속 코드가 필요합니다.");
        // The listener is loopback-only. The documented proxy overwrites this
        // header, rather than trusting the Internet client's forwarded headers.
        const remote = auth.secure ? String(req.headers["x-codexm-client-ip"] || "proxy") : (req.socket.remoteAddress || "local");
        const cookie = req.url === "/auth/login" ? await auth.login(data.username, data.password, remote) : auth.exchange(data.token, remote);
        if (req.url === "/auth/login") {
          const session = auth.session(auth.cookie(cookie))!;
          try { await webAccounts.enroll(auth.principal(session), data.password); }
          catch { auth.logout(session); throw new LoginError("로그인 정보를 준비하지 못했습니다.", 503); }
        }
        res.setHeader(
          "Set-Cookie",
          auth.cookie(cookie),
        );
        res.end("{}");
      } else if (req.url === "/auth/ticket" || req.url === "/auth/renew") {
        const { session, cookie } = auth.resume(req.headers.cookie);
        const principal = auth.principal(session);
        if (req.url === "/auth/ticket") await webAccounts.enroll(principal);
        const result = req.url === "/auth/ticket" ? {
          ticket: auth.ticket(session), principal, admin: principal === webAdmin, historyScope: auth.historyScope(session),
          assignedThread: auth.assignedThread(principal), memberSkills: auth.externalTools(principal),
        } : {};
        if (cookie) res.setHeader("Set-Cookie", cookie);
        res.end(JSON.stringify(result));
      } else if (req.url === "/auth/terminal-ticket") {
        const session = auth.session(req.headers.cookie);
        if (!session) throw new LoginError("로그인이 필요합니다.");
        if (auth.principal(session) !== webAdmin) throw new LoginError("이 계정에서는 터미널을 사용할 수 없습니다.", 403);
        const input = await body(req);
        if (input?.thread && !(await canAccessThread(session, input.thread))) throw new LoginError("채팅을 찾을 수 없습니다.", 404);
        res.end(JSON.stringify(await terminal.ticket(req.headers.cookie, input)));
      } else {
        const session = auth.session(req.headers.cookie);
        if (!session) throw new Error("로그인이 필요합니다.");
        if (req.url === "/auth/push") {
          if (auth.principal(session) !== webAdmin) throw new LoginError("이 계정에서는 기기 알림을 설정할 수 없습니다.", 403);
          if (!pushes) throw new LoginError("서버 알림 설정을 읽을 수 없습니다.", 503);
          const data = await body(req);
          try {
            res.end(JSON.stringify(await pushes.action(auth.notificationOwner(session), data, async id => {
              if (!(await canAccessThread(session, id))) return undefined;
              const thread: ChatThread | null = await bridge.call("web.thread", { thread_id: id });
              return thread ? chatTitle(thread) : undefined;
            })));
          }
          catch (error) {
            if (error instanceof LoginError) throw error;
            throw new LoginError("서버에서 알림 요청을 처리하지 못했습니다.", 503);
          }
        }
        else if (req.url === "/auth/chat-markdown") {
          const { thread } = await body(req);
          const permitted = () => canAccessThread(session, thread);
          if (typeof thread !== "string" || !thread || chatIdFromPath("/chat/" + thread) !== thread ||
            !await permitted()) throw new LoginError("내보낼 채팅을 찾을 수 없습니다.", 404);
          const principal = auth.principal(session), browser = auth.notificationOwner(session);
          const stopped = () => res.destroyed || auth.session(req.headers.cookie) !== session;
          try {
            const chat: ChatThread = await bridge.call("web.thread", { thread_id: thread, web_principal: principal }, browser);
            if (chat?.id !== thread || stopped() || !await permitted()) throw new Error("unavailable");
            const revision: string = await bridge.call("web.historyVersion", { thread_id: thread }, browser);
            const read = transcriptReader(historyCache, bridge, state!, principal, browser, thread, revision, stopped, true);
            await downloadMarkdown(res, chat, origin, read, readLegacyMemberAuthors(state!, thread), permitted);
          } catch {
            if (res.headersSent || res.destroyed) { res.destroy(); return; }
            throw new LoginError("전체 대화를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.", 503);
          }
          return;
        }
        else if (req.url === "/auth/answer-pdf") {
          const data = await body(req, maxAnswerBytes * 2);
          if (typeof data?.thread !== "string" || typeof data?.text !== "string" ||
              !(await canAccessThread(session, data.thread))) throw new LoginError("내보낼 채팅을 찾을 수 없습니다.", 404);
          const pdf = await answerPDF(data.text);
          if (!(await canAccessThread(session, data.thread))) throw new LoginError("내보낼 채팅을 찾을 수 없습니다.", 404);
          res.setHeader("Content-Type", "application/pdf");
          res.setHeader("Content-Disposition", 'attachment; filename="codexm-answer.pdf"');
          res.end(pdf);
        } else if (req.url === "/auth/logout") {
          const data = await body(req);
          const admin = auth.principal(session) === webAdmin;
          const browser = auth.logout(session);
          terminal.closeBrowser(session);
          try { if (admin) pushes?.logout(browser, data?.endpoint); }
          catch { console.error("CodexM push subscription could not be removed"); }
          // Revoke web access immediately; cancel only this browser's owned
          // pending auth helper, never a conversation or another browser's login.
          if (browser) void bridge.call("login.status", {}, browser).then(result => {
            if (result.status === "pending" || result.status === "verifying")
              return bridge.call("login.cancel", { login_id: result.login_id }, browser, randomUUID(), true);
          }).catch(() => { /* Bridge exit also cleans owned login helpers. */ });
          res.setHeader(
            "Set-Cookie",
            auth.cookie("", true),
          );
          res.end("{}");
        } else {
          res.writeHead(404);
          res.end("{}");
        }
      }
    } catch (error) {
      const code = error instanceof LoginError ? error.status : 401;
      let password: boolean | undefined;
      if (code === 401 && req.url === "/auth/ticket") {
        try { password = auth.secure || auth.passwordEnabled(); }
        catch { /* Keep the original session error if the login file is unavailable. */ }
      }
      if (code === 429) res.setHeader("Retry-After", "60");
      res.writeHead(code);
      res.end(JSON.stringify({ error: error instanceof SyntaxError ? "잘못된 요청입니다." : (error as Error).message, password }));
    }
  },
);
// Caddy pools loopback HTTP/1.1 connections for two minutes by default.
// Keep the upstream alive longer so a POST won't race its idle close.
WebApp.httpServer.keepAliveTimeout = 130_000;
WebApp.httpServer.prependListener("upgrade", (req, socket, head) => {
  if (!auth.validRequest(req.headers.host, req.headers.origin, true))
    socket.destroy();
  else terminal.upgrade(req, socket, head);
});
// SockJS filters Origin out of httpHeaders. It was validated on the HTTP
// upgrade/request; DDP still requires its own single-use ticket below.
Meteor.onConnection((connection) => {
  if (
    !auth.validRequest(
      connection.httpHeaders.host,
      connection.httpHeaders.origin,
      false,
    )
  ) {
    connection.close();
    return;
  }
  connections.set(connection.id, connection);
  connection.onClose(() => {
    connections.delete(connection.id);
    webAccounts.disconnect(connection.id);
    auth.disconnect(connection.id);
  });
});
Meteor.methods({
  "codexm.authenticate"(ticket: string) {
    if (!this.connection) throw new Meteor.Error("authentication_required");
    try {
      auth.authenticate(this.connection.id, ticket, () =>
        this.connection?.close(),
      );
      if (this.userId !== webAccounts.identity(this.connection.id).principal) throw new Error("login mismatch");
      return true;
    } catch {
      auth.disconnect(this.connection.id);
      throw new Meteor.Error("authentication_required");
    }
  },
  "codexm.refreshCatalog"() {
    owner(this.connection?.id);
    this.unblock();
    return catalogCache.refresh().catch(() => {});
  },
  "codexm.applyChatDefaults"(input: unknown) {
    const { principal } = identity(this.connection?.id);
    if (auth.assignedThread(principal)) throw new Meteor.Error("forbidden");
    const patch = parseChatSettingsPatch(input);
    if (!patch) throw new Meteor.Error("invalid_input", "적용할 채팅 설정을 확인해 주세요.");
    if (principal !== webAdmin && patch.account !== undefined)
      throw new Meteor.Error("forbidden", "이 로그인에서는 실행 계정을 변경할 수 없습니다.");
    let values: ChatSettings;
    try { values = saveChatDefaults(state!, principal, patch); }
    catch { throw new Meteor.Error("settings_unavailable", "채팅 설정을 저장하지 못했습니다."); }
    chatDefaultsChanges.emit(principal, values);
  },
  async "codexm.applyIdleAccount"(account: string) {
    const connection = this.connection?.id;
    const { principal, browser } = identity(connection);
    if (principal !== webAdmin || auth.assignedThread(principal)) throw new Meteor.Error("forbidden");
    if (!parseChatSettingsPatch({ account })?.account) throw new Meteor.Error("invalid_input");
    let candidates: string[], excluded: Record<string, string>;
    try {
      await ownership.ready();
      candidates = await catalogCache.accountTargets(account, id => ownership.owns(principal, id));
      excluded = await bridge.call("web.accountExclusions", { web_principal: principal }, browser);
    } catch {
      throw new Meteor.Error("state_unavailable", "등록 계정이나 채팅 상태를 확인하지 못해 변경하지 않았습니다.");
    }
    const current = identity(connection);
    if (current.browser !== browser || current.principal !== principal) throw new Meteor.Error("authentication_required");
    const targets = new Set(candidates.filter(id => !Object.hasOwn(excluded, id)));
    try { saveIdleAccounts(state!, principal, [...targets], account); }
    catch { throw settingsUnavailable(); }
    // Re-publish just the open subscriptions, including other browsers.
    for (const key of chatSettingsChanges.eventNames()) {
      if (typeof key !== "string" || !key.startsWith(principal + ":")) continue;
      const thread = key.slice(principal.length + 1);
      if (targets.has(thread)) chatSettingsChanges.emit(key, readThreadSettings(state!, principal, thread));
    }
    const running = candidates.filter(id => excluded[id] === "running").length;
    return { applied: targets.size, running, unknown: candidates.length - targets.size - running };
  },
  async "codexm.saveChatSettings"(thread: string, input: unknown, importing = false) {
    const connection = this.connection?.id;
    const session = await chatSettingsSession(connection, thread);
    if (!allowsChatSettings(connection, session, thread)) throw chatNotFound();
    const { principal } = session;
    let values: ChatSettings;
    if (importing === true) {
      const legacy = parseChatSettings(input);
      if (!legacy) throw new Meteor.Error("invalid_input");
      if (principal !== webAdmin) delete legacy.account;
      try { values = saveThreadSettings(state!, principal, thread, { legacy }); }
      catch { throw settingsUnavailable(); }
    } else {
      const patch = parseChatSettingsPatch(input);
      if (!patch || importing !== false) throw new Meteor.Error("invalid_input");
      if (principal !== webAdmin && patch.account !== undefined) throw new Meteor.Error("forbidden");
      try { values = saveThreadSettings(state!, principal, thread, { patch }); }
      catch { throw settingsUnavailable(); }
    }
    chatSettingsChanges.emit(`${principal}:${thread}`, values);
  },
  async "codexm.setMemberColor"(thread: string, member: string, color: string) {
    const connection = this.connection?.id;
    const { browser, principal } = identity(connection);
    if (principal !== webAdmin) throw new Meteor.Error("forbidden");
    if (typeof thread !== "string" || chatIdFromPath("/chat/" + thread) !== thread ||
        typeof member !== "string" || !memberPrincipalPattern.test(member) ||
        typeof color !== "string" || !memberColorPattern.test(color)) throw new Meteor.Error("invalid_input");
    if (!await ownership.permits(principal, thread)) throw chatNotFound();
    const current = identity(connection);
    if (current.browser !== browser || current.principal !== principal) throw chatNotFound();
    try {
      if (!isMemberParticipant(state!, thread, member, readLegacyMemberAuthors(state!, thread)))
        throw chatNotFound();
      saveMemberColor(state!, member, color);
    } catch (error) {
      if (error instanceof Meteor.Error) throw error;
      throw new Meteor.Error("settings_unavailable", "회원 색상을 저장하지 못했습니다.");
    }
    memberColorChanges.emit("changed");
  },
  async "codexm.cachedHistory"(params: Record<string, unknown>) {
    const connection = this.connection?.id;
    const session = identity(connection);
    const { browser, principal } = session;
    if (!params || typeof params !== "object" || Array.isArray(params))
      throw new Meteor.Error("invalid_input");
    this.unblock();
    const thread = params.thread_id;
    if (typeof thread !== "string" || !await ownership.permits(principal, thread, auth.assignedThread(principal)) ||
        !allowsChatSettings(connection, session, thread)) throw chatNotFound();
    const page = params.preview === true && !params.cursor
      ? await historyCache.preview(thread)
      : await historyCache.peek(params, id => bridge.call("web.historyVersion", { thread_id: id }, browser));
    if (!allowsChatSettings(connection, session, thread)) throw chatNotFound();
    return page;
  },
  async "codexm.prefetchHistory"(params: Record<string, unknown>) {
    const connection = this.connection?.id;
    const { browser, principal } = identity(connection);
    if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 8192)
      throw new Meteor.Error("invalid_input");
    this.unblock();
    await ownership.ready();
    if (!ownership.owns(principal, params.thread_id, auth.assignedThread(principal))) throw chatNotFound();
    const stillSignedIn = () => {
      const current = identity(connection);
      return current.browser === browser && current.principal === principal;
    };
    const idle = () => stillSignedIn() && !bridge.busy;
    const page = await historyCache.prefetch(params,
      thread => idle() ? bridge.call("web.historyVersion", { thread_id: thread }, browser) : Promise.resolve(null),
      (thread, revision) => idle() ? bridge.call("web.historyPage", { thread_id: thread, history_revision: revision }, browser) : Promise.resolve(null),
    );
    if (!stillSignedIn()) throw chatNotFound();
    return page;
  },
  async "codexm.call"(
    method: string,
    params: Record<string, unknown>,
    operation: string,
  ) {
    const { browser, principal } = identity(this.connection?.id);
    const admin = principal === webAdmin;
    const assigned = auth.assignedThread(principal);
    const memberSkills = !!assigned && auth.externalTools(principal);
    if (
      typeof method !== "string" ||
      !params ||
      Array.isArray(params) ||
      typeof params !== "object" ||
      JSON.stringify(params).length > 500_000 ||
      typeof operation !== "string"
    )
      throw new Meteor.Error("invalid_input");
    if (!capabilities) await bootstrap();
    const spec = methods.get(method);
    if (!spec || internalMethods.has(method)) throw new Meteor.Error("unsupported");
    if (method.startsWith("web.") && !webThreadMethods.has(method) && !globalWebMethods.has(method))
      throw new Meteor.Error("unsupported");
    if (!admin && !webMemberMethods.has(method) && method !== "web.skills")
      throw new Meteor.Error("forbidden", "이 계정에서 사용할 수 없는 기능입니다.");
    if (assigned && !assignedChatMethods.has(method) && !(memberSkills && method === "web.skills")) throw new Meteor.Error("forbidden", "지정된 채팅에서만 작업할 수 있습니다.");
    if (spec.mutation && !/^[A-Za-z0-9_-]{16,128}$/.test(operation))
      throw new Meteor.Error("invalid_input", "요청 ID가 필요합니다.");
    if (!spec.mutation && method.startsWith("web.")) this.unblock();
    try {
      await ownership.ready();
      owner(this.connection?.id);
      if (webThreadMethods.has(method) && !(method === "web.activity" && !params.thread_id) &&
          !await ownership.permits(principal, params.thread_id, assigned)) throw chatNotFound();
      owner(this.connection?.id);
      // Only the authenticated session can supply a web principal. The
      // bridge resolves any assigned runtime account from the operator grant.
      params = { ...params, web_principal: principal };
      if (!admin) {
        if (method === "web.skills" && !memberSkills) return [];
        if (method === "web.create") params = { web_principal: principal };
        if (method === "web.send" && (params.gui_handoff || params.mode === "relay" ||
          params.switch_account || params.goal || params.plan || (!memberSkills && Array.isArray(params.skills) && params.skills.length)))
          throw new Meteor.Error("forbidden", "회원 채팅에서는 일반 메시지를 보낼 수 있습니다.");
        if (method === "web.queueUpdate" && params.switch_account)
          throw new Meteor.Error("forbidden", "회원 채팅의 실행 계정은 변경할 수 없습니다.");
        params.account = "default";
        if (assigned && method === "web.activity") params.thread_id = assigned;
      }
      if (method === "web.catalog") {
        const result = await catalogCache.read(params, { id: principal, owns: id => ownership.owns(principal, id, assigned),
          metadata: admin ? undefined : { projects: [], accounts: [], defaultAccount: "default",
            guiQuitAvailable: false, defaultCwd: "" } });
        owner(this.connection?.id);
        return result;
      }
      if (method === "web.history") {
        const result = await historyCache.read(params, revision => bridge.call(method, { ...params, history_revision: revision }, browser));
        owner(this.connection?.id);
        return result;
      }
      const result = await bridge.call(
        method,
        params,
        browser,
        operation,
        spec.mutation,
      );
      if (spec.mutation && typeof params.thread_id === "string" && webThreadMethods.has(method))
        historyChanges.emit(params.thread_id);
      if (!spec.mutation && method.startsWith("web.")) owner(this.connection?.id);
      if (method === "web.activity") {
        result.threads = Object.fromEntries(Object.entries(result.threads ?? {}).filter(([id]) => ownership.owns(principal, id, assigned)));
      }
      if (method === "web.delete" && result?.deleted === true && typeof result.thread_id === "string") {
        await Promise.all([historyCache.deleted(result.thread_id), deleteArtifacts(state!, result.thread_id)]);
      }
      if (catalogMutations.has(method)) await catalogCache.refresh(true).catch(() => {});
      else if (method === "login.status" && result?.status === "succeeded" && typeof result.login_id === "string" &&
          !catalogLogins.has(result.login_id)) {
        catalogLogins.add(result.login_id);
        void catalogCache.refresh(true).catch(() => catalogLogins.delete(result.login_id));
      } else if (method === "web.send" && !catalogAfterSend) {
        // New chats enter the native index after the first turn is persisted.
        // Coalesce sends and leave that write off the request's critical path.
        catalogAfterSend = setTimeout(() => {
          catalogAfterSend = undefined;
          void catalogCache.refresh(true).catch(() => {});
        }, 1000).unref();
      }
      return result;
    } catch (error) {
      if (error instanceof Meteor.Error) throw error;
      throw bridgeError(error);
    }
  },
});
// Publish matches only. One search per connection, with no subscription to
// individual histories. An unsubscribe stops the walk after its current read.
const activeSearches = new Map<string, () => void>();
Meteor.publish("codexm.recentSearch", function (id: string, query: string, project: string, section: string) {
  const connection = this.connection.id;
  const { principal, browser } = identity(connection);
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || typeof query !== "string" ||
    !query.trim() || Buffer.byteLength(query) > 500 || typeof project !== "string" ||
    Buffer.byteLength(project) > 256 || !["pinned", "chats", "archived"].includes(section) ||
    auth.assignedThread(principal)) throw new Meteor.Error("invalid_input");
  const needle = searchText(query.trim());
  activeSearches.get(connection)?.();
  let cancelled = false;
  const stop = () => {
    cancelled = true;
    if (activeSearches.get(connection) === stop) activeSearches.delete(connection);
  };
  activeSearches.set(connection, stop);
  this.onStop(stop);
  const stopped = () => cancelled;
  const authorized = () => {
    const current = identity(connection);
    if (current.principal !== principal || current.browser !== browser || auth.assignedThread(principal)) throw chatNotFound();
  };
  const scope = { id: principal, owns: (thread: string) => ownership.owns(principal, thread) };
  async function* candidates() {
    let cursor = "";
    do {
      if (stopped()) return;
      authorized();
      const page = await catalogCache.read({ section, project_id: project, cursor, limit: 100 }, scope);
      for (const thread of page.threads) {
        if (stopped()) return;
        if (scope.owns(thread.id)) yield thread;
      }
      cursor = page.nextCursor ?? "";
    } while (cursor);
  }
  this.added("codexm_recent_search", id, { batch: { threads: [], checked: 0, missed: 0, done: false } });
  this.ready();
  const run = async () => {
    await ownership.ready();
    if (stopped()) return;
    authorized();
    const sources: { thread: string; revision: string }[] = await bridge.call("web.historySources");
    const revisions = new Map(sources.map(row => [row.thread, row.revision]));
    await searchConversations(candidates(), needle, thread =>
      transcriptReader(historyCache, bridge, state!, principal, browser, thread, revisions.get(thread) ?? "", stopped),
    stopped, batch => {
      authorized();
      batch.threads = batch.threads.filter(chat => scope.owns(chat.id));
      this.changed("codexm_recent_search", id, { batch });
    });
  };
  void run().catch(() => {
    if (!stopped()) this.error(new Meteor.Error("search_failed", "최근 대화를 검색하지 못했습니다."));
  }).finally(stop);
});

// A small invalidation and appearance patch keep the existing history cursor.
Meteor.publish("codexm.chatChanges", async function (thread: string) {
  const connection = this.connection.id;
  const session = identity(connection);
  if (typeof thread !== "string" || !thread || chatIdFromPath("/chat/" + thread) !== thread) throw chatNotFound();
  let stopped = false, sequence = 0, lastRevision = "", lastColors = "";
  const stillAuthorized = () => {
    if (stopped) return false;
    try {
      const current = identity(connection);
      if (current.principal === session.principal && current.browser === session.browser &&
          ownership.owns(current.principal, thread, auth.assignedThread(current.principal))) return true;
    } catch { /* The session may have ended. */ }
    this.error(chatNotFound());
    return false;
  };
  let legacy: ReturnType<typeof readLegacyMemberAuthors> = {};
  const colorPatch = () => {
    try {
      const colors = readMemberColors(state!, thread, legacy);
      const encoded = JSON.stringify(colors);
      if (encoded === lastColors) return {};
      lastColors = encoded;
      return { colors };
    } catch { return {}; }
  };
  const notify = (revision?: string) => {
    if (revision && revision === lastRevision || !stillAuthorized()) return;
    if (revision) lastRevision = revision;
    this.changed("codexm_history_watch", thread, { sequence: ++sequence, ...colorPatch() });
  };
  const notifyColors = () => {
    if (!stillAuthorized()) return;
    const patch = colorPatch();
    if (patch.colors) this.changed("codexm_history_watch", thread, patch);
  };
  this.onStop(() => {
    stopped = true;
    historyChanges.off(thread, notify);
    memberColorChanges.off("changed", notifyColors);
  });
  if (!await ownership.permits(session.principal, thread, auth.assignedThread(session.principal))) throw chatNotFound();
  if (!stillAuthorized()) return;
  try { legacy = readLegacyMemberAuthors(state!, thread); }
  catch { /* A local import error should not hide the conversation. */ }
  this.added("codexm_history_watch", thread, { sequence: 0, legacy, ...colorPatch() });
  historyChanges.on(thread, notify);
  memberColorChanges.on("changed", notifyColors);
  this.ready();
});

Meteor.publish("codexm.chatSettings", async function (thread: string) {
  let stopped = false;
  this.onStop(() => { stopped = true; });
  const connection = this.connection.id;
  const session = await chatSettingsSession(connection, thread);
  if (stopped) return;
  if (!allowsChatSettings(connection, session, thread)) throw chatNotFound();
  const id = `${session.principal}:${thread}`;
  let values: ChatSettings;
  try { values = readThreadSettings(state!, session.principal, thread); }
  catch { throw settingsUnavailable(); }
  const changed = (values: ChatSettings) => {
    try {
      if (allowsChatSettings(connection, session, thread)) {
        this.changed("codexm_chat_settings", id, { values });
        return;
      }
    } catch { /* The connection may have signed out. */ }
    this.error(chatNotFound());
  };
  this.added("codexm_chat_settings", id, { values });
  chatSettingsChanges.on(id, changed);
  this.onStop(() => chatSettingsChanges.off(id, changed));
  this.ready();
});

const hostUsage = new HostUsageSampler();
Meteor.publish("codexm.hostUsage", function () {
  const { principal, browser } = identity(this.connection.id);
  if (principal !== webAdmin) throw new Meteor.Error("forbidden");
  if (process.platform !== "darwin") { this.ready(); return; }
  this.added("codexm_host_usage", "local", { values: hostUsage.snapshot });
  this.onStop(hostUsage.subscribe(values => {
    try {
      const current = identity(this.connection.id);
      if (current.principal === principal && current.browser === browser) {
        this.changed("codexm_host_usage", "local", { values });
        return;
      }
    } catch { /* The browser may have signed out. */ }
    this.error(new Meteor.Error("authentication_required"));
  }));
  this.ready();
});

Meteor.publish("codexm.state", function () {
  const { principal, browser } = identity(this.connection.id);
  const defaultsChanged = (values: ChatSettings) => {
    try {
      const current = identity(this.connection.id);
      if (current.principal === principal && current.browser === browser)
        this.changed("codexm_view", "chat-defaults", { values });
    } catch { /* The browser has signed out. */ }
  };
  try {
    this.added("codexm_view", "chat-defaults", { values: readChatDefaults(state!, principal) });
  } catch {
    this.added("codexm_view", "chat-defaults", { values: emptyChatSettings, error: "저장된 채팅 설정을 읽지 못했습니다." });
  }
  chatDefaultsChanges.on(principal, defaultsChanged);
  let stopped = false,
    running = false,
    dirty = false,
    previous = "",
    ready = false;
  const refresh = async () => {
    if (stopped) return;
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      const { principal } = identity(this.connection.id);
      const admin = principal === webAdmin;
      const caps = await bootstrap();
      const snapshot = admin ? { accounts: (await bridge.call("snapshot")).accounts } : { accounts: [] };
      owner(this.connection.id);
      if (stopped) return;
      const doc = { capabilities: caps, snapshot, webOnly: process.env.CODEXM_WEB_ONLY === "true",
        terminalAvailable: admin && terminal.available, connectionError: "" },
        serialized = JSON.stringify(doc, (key, value) =>
          key === "observed_at" ? undefined : value,
        );
      if (serialized !== previous) {
        if (ready) this.changed("codexm_view", "state", doc);
        else this.added("codexm_view", "state", doc);
        previous = serialized;
      }
      if (!ready) {
        this.ready();
        ready = true;
      }

    } catch (error) {
      if (!stopped) {
        if ((error as any).error === "authentication_required")
          this.error(error as Meteor.Error);
        else {
          const doc = { connectionError: (error as Error).message };
          if (ready) this.changed("codexm_view", "state", doc);
        }
      }
    } finally {
      running = false;
      if (dirty) {
        dirty = false;
        void refresh();
      }
    }
  };
  const notify = () => {
    void refresh();
  };
  bridge.on("notification", notify);
  const timer = setInterval(notify, 5000);
  void refresh();
  this.onStop(() => {
    stopped = true;
    clearInterval(timer);
    bridge.off("notification", notify);
    chatDefaultsChanges.off(principal, defaultsChanged);
  });
});
Meteor.startup(async () => {
  bridge.start();
  writeFileSync(
    join(state!, "ready.json"),
    JSON.stringify({ pid: process.pid, origin, protocolVersion: 1 }),
    { mode: 0o600 },
  );
  try {
    await bootstrap();
    await ownership.ready();
    // A local CLI can finish creating a named chat while the web stays open.
    // The CLI signals only after the native index and ownership are ready.
    const catalogWatch = watch(join(state!, "ownership-v1"), { persistent: false }, (event, file) => {
      if (event === "rename" && file === "app-chat-created")
        void catalogCache.refresh(true).catch(() => {});
    });
    catalogWatch.on("error", () => catalogWatch.close());
  } catch {
    /* State publication and periodic catalog refresh continue. */
  }
  if (pushes) setInterval(() => {
    void pushes.poll().catch(() => { /* Poll again after a temporary read failure. */ });
  }, 5000).unref();
  const refreshCatalog = () => { void catalogCache.refresh().catch(() => {}); };
  refreshCatalog();
  setInterval(refreshCatalog, 60_000).unref();
  if (process.env.CODEXM_WEB_ONLY === "true") {
    const deliverQueuedInput = async () => {
      await bridge.call("web.dispatchQueued").catch(() => { /* Pending requests remain durable. */ });
      setTimeout(deliverQueuedInput, 1100).unref();
    };
    void deliverQueuedInput();
  }
  // Reconcile native CLI/GUI writes even when every browser is closed.
  const refreshHistory = async () => {
    if (bridge.busy) {
      setTimeout(refreshHistory, 750).unref();
      return;
    }
    await historyCache.refresh(
      async () => {
        const sources: Array<{ thread: string; revision: string }> = await bridge.call("web.historySources");
        for (const source of sources) historyChanges.emit(source.thread, source.revision);
        return sources;
      },
      (source, cursor) => bridge.call("web.historyPage", { thread_id: source.thread, history_revision: source.revision, cursor }),
      () => bridge.busy,
    ).catch(() => { /* The next scan resumes from its last durable cursor. */ });
    setTimeout(refreshHistory, 5000).unref();
  };
  void refreshHistory();
});
process.on("exit", () => bridge.close());
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, async () => {
    bridge.close();
    await database.close().finally(() => process.exit(0));
  });
