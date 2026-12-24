import { randomBytes, createHash, timingSafeEqual, pbkdf2 } from "node:crypto";
import { promisify } from "node:util";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const derive = promisify(pbkdf2);
const day = 24 * 60 * 60 * 1000;
const sessionLifetime = 90 * day;
export const webAdmin = "owner";
const memberID = /^[0-9a-f]{64}$/;
const usernamePattern = /^[A-Za-z0-9_.@-]{1,64}$/;
type Login = { username: string; algorithm: string; iterations: number; salt: string; hash: string; thread?: string; workspace?: string; codex_account?: string; external_tools?: boolean };
type Session = { owner: string; expires: number; credential?: string; principal?: string };
export class LoginError extends Error {
  constructor(message: string, readonly status = 401) { super(message); }
}
export class LocalAuth {
  private sessions = new Map<string, Session>();
  private tickets = new Map<string, { session: string; expires: number }>();
  private attempts = new Map<string, { count: number; until: number }>();
  private inFlight = 0;
  readonly secure: boolean;
  readonly connections = new Map<
    string,
    { session: string; close: () => void }
  >();
  constructor(
    readonly dir: string,
    readonly origin: string,
    private now = Date.now,
    private readonly allowMembers = true,
  ) {
    const url = new URL(origin);
    this.secure = url.protocol === "https:";
    if (
      (!this.secure && (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) ||
      url.origin !== origin || url.pathname !== "/" || url.username || url.password || url.search || url.hash
    )
      throw new Error("an exact HTTPS or local HTTP origin is required");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.secure && !this.loginRecord()) throw new Error("public HTTPS requires a configured web login");
    try {
      const stored: [string, Session][] = JSON.parse(
        readFileSync(join(dir, "sessions.json"), "utf8"),
      );
      this.sessions = new Map(
        stored.filter(
          ([key, s]) =>
            /^[a-f0-9]{64}$/.test(key) &&
            s.expires > now() &&
            s.owner.length >= 16,
        ),
      );
    } catch {
      /* First launch or expired local sessions. */
    }
    if (!this.passwordEnabled()) this.rotateAccess();
  }
  private loginRecord(principal = webAdmin): Login | null {
    if (principal !== webAdmin && (!this.allowMembers || !memberID.test(principal))) return null;
    let filename = principal === webAdmin ? join(this.dir, "login.json") : join(this.dir, "members", principal + ".json");
    let assigned = false;
    if (principal !== webAdmin) {
      const scoped = join(this.dir, "assigned-members", principal + ".json");
      try { lstatSync(scoped); filename = scoped; assigned = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    let text: string;
    try {
      const info = lstatSync(filename);
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) throw new Error("invalid web login file permissions");
      text = readFileSync(filename, "utf8");
    } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    const row = JSON.parse(text) as Login;
    if (typeof row.username !== "string" || !usernamePattern.test(row.username) || row.algorithm !== "pbkdf2-sha256" || row.iterations !== 600000 || !/^[a-f0-9]{64}$/.test(row.salt) || !/^[a-f0-9]{64}$/.test(row.hash) ||
        (principal !== webAdmin && digest(row.username.toLowerCase()) !== principal)) throw new Error("invalid web login configuration");
    if (assigned || row.thread !== undefined || row.workspace !== undefined) {
      if (!assigned || typeof row.thread !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.thread) ||
        typeof row.workspace !== "string" || !row.workspace.startsWith("/"))
        throw new Error("invalid assigned thread configuration");
    }
    if (row.codex_account !== undefined &&
        (!assigned || typeof row.codex_account !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(row.codex_account) || row.codex_account === "default"))
      throw new Error("invalid assigned Codex account configuration");
    if (row.external_tools !== undefined &&
        (!assigned || !row.codex_account || typeof row.external_tools !== "boolean"))
      throw new Error("invalid assigned tool policy");
    return row;
  }
  passwordEnabled() { return !!this.loginRecord(); }
  externalTools(principal: string) { return this.loginRecord(principal)?.external_tools === true; }
  assignedThread(principal: string) { return this.loginRecord(principal)?.thread; }
  username(principal: string) { return this.loginRecord(principal)?.username; }
  credential(principal = webAdmin) {
    const row = this.loginRecord(principal);
    return row ? digest(JSON.stringify(row)) : principal === webAdmin && !this.secure ? "" : undefined;
  }
  notificationScope() { return digest(this.origin + "\0" + this.credential()); }
  notificationOwner(session: string) {
    const row = this.sessions.get(session);
    if (!this.validSession(row)) throw new LoginError("로그인이 필요합니다.");
    return row!.owner;
  }
  historyScope(session: string) {
    return digest("codexm-history\0" + this.notificationOwner(session));
  }
  private validSession(session: Session | undefined) {
    return !!session && session.expires > this.now() && (session.credential || "") === this.credential(session.principal);
  }
  principal(session: string) {
    const row = this.sessions.get(session);
    if (!this.validSession(row)) throw new LoginError("로그인이 필요합니다.");
    return row!.principal ?? webAdmin;
  }
  identity(connection: string) {
    const row = this.connections.get(connection);
    const session = row && this.sessions.get(row.session);
    if (!this.validSession(session)) throw new LoginError("로그인이 필요합니다.");
    return { browser: session!.owner, principal: session!.principal ?? webAdmin };
  }
  private throttle(remote: string) {
    const now = this.now();
    for (const [key, row] of this.attempts) if (row.until <= now) this.attempts.delete(key);
    if (this.attempts.size >= 2048) throw new LoginError("로그인 요청이 너무 많습니다. 잠시 후 다시 시도하세요.", 429);
    for (const [key, max] of [["global", 60], ["remote:" + remote, 10]] as const) {
      const row = this.attempts.get(key) || { count: 0, until: now + 60000 };
      row.count++; this.attempts.set(key, row);
      if (row.count > max) throw new LoginError("로그인 요청이 너무 많습니다. 잠시 후 다시 시도하세요.", 429);
    }
  }
  async login(username: unknown, password: unknown, remote: string) {
    this.throttle(remote);
    const admin = this.loginRecord();
    const denied = () => new LoginError("아이디 또는 비밀번호가 올바르지 않습니다.");
    if (!admin || typeof username !== "string" || !usernamePattern.test(username) || typeof password !== "string" || Buffer.byteLength(password) > 1024) throw denied();
    const principal = username === admin.username ? webAdmin : digest(username.toLowerCase());
    const row = principal === webAdmin ? admin : this.loginRecord(principal) ?? admin;
    if (this.inFlight >= 2) throw new LoginError("로그인 요청이 처리 중입니다. 잠시 후 다시 시도하세요.", 429);
    this.inFlight++;
    try {
      const hash = await derive(password, Buffer.from(row.salt, "hex"), row.iterations, 32, "sha256");
      const credential = digest(JSON.stringify(row));
      if (!timingSafeEqual(hash, Buffer.from(row.hash, "hex")) || !timingSafeEqual(Buffer.from(digest(username)), Buffer.from(digest(row.username))) || credential !== this.credential(principal)) throw denied();
      return this.createSession(principal, credential);
    } finally { this.inFlight--; }
  }
  cookie(token: string, expire = false) {
    return `codexm_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${expire ? 0 : sessionLifetime / 1000}${this.secure ? "; Secure" : ""}`;
  }
  private save() {
    const path = join(this.dir, "sessions.json");
    writeFileSync(path + ".next", JSON.stringify([...this.sessions]), {
      mode: 0o600,
    });
    renameSync(path + ".next", path);
  }
  rotateAccess() {
    const token = secret();
    const path = join(this.dir, "access");
    writeFileSync(path + ".next", token + "\n", { mode: 0o600 });
    renameSync(path + ".next", path);
  }
  validRequest(
    host: string | undefined,
    origin: string | undefined,
    requireOrigin = false,
  ) {
    return (
      host === new URL(this.origin).host &&
      (origin === this.origin || (!requireOrigin && origin === undefined))
    );
  }
  exchange(token: string, remote: string) {
    if (this.passwordEnabled() || this.secure) throw new LoginError("아이디와 비밀번호로 로그인하세요.");
    this.throttle(remote);
    // The local launcher can rotate this private file for a second browser.
    // Reading and consuming it are synchronous: only one exchange can win.
    let bootstrap = "";
    try {
      bootstrap = readFileSync(join(this.dir, "access"), "utf8").trim();
    } catch {}
    if (
      !bootstrap ||
      token.length > 256 ||
      !timingSafeEqual(
        Buffer.from(digest(token)),
        Buffer.from(digest(bootstrap)),
      )
    )
      throw new Error(
        "접속 코드가 만료되었거나 올바르지 않습니다. codexm web을 다시 실행하세요.",
      );
    unlinkSync(join(this.dir, "access"));
    return this.createSession();
  }
  private createSession(principal = webAdmin, credential = this.credential(principal)) {
    const now = this.now(), cookie = secret();
    for (const [key, s] of this.sessions)
      if (!this.validSession(s)) this.sessions.delete(key);
    if (this.sessions.size >= 64)
      throw new Error("브라우저 세션 한도를 초과했습니다.");
    this.sessions.set(digest(cookie), {
      owner: secret(),
      expires: now + sessionLifetime,
      credential,
      principal,
    });
    this.save();
    return cookie;
  }
  private activeSession(cookieHeader: string | undefined) {
    const token = cookieHeader
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith("codexm_session="))
      ?.slice(15);
    if (!token || token.length > 128) return null;
    const key = digest(token),
      s = this.sessions.get(key);
    return s && this.validSession(s) ? { key, token, row: s } : null;
  }
  session(cookieHeader: string | undefined) {
    return this.activeSession(cookieHeader)?.key ?? null;
  }
  resume(cookieHeader: string | undefined) {
    const current = this.activeSession(cookieHeader);
    if (!current) throw new LoginError("로그인이 필요합니다.");
    const { key, token, row } = current;
    const expires = this.now() + sessionLifetime;
    if (row.expires > expires - day) return { session: key };
    // Keep the same browser owner and token while extending both server and
    // cookie expiry. A legacy session that is still valid is renewed here too.
    this.sessions.set(key, { ...row, expires });
    try {
      this.save();
    } catch {
      this.sessions.set(key, row);
      throw new LoginError("로그인 유지 상태를 저장하지 못했습니다.", 503);
    }
    return { session: key, cookie: this.cookie(token) };
  }
  ticket(session: string) {
    if (!this.validSession(this.sessions.get(session))) throw new LoginError("인증이 필요합니다.");
    for (const [key, value] of this.tickets)
      if (value.expires <= this.now()) this.tickets.delete(key);
    if (this.tickets.size >= 128) throw new LoginError("접속 요청이 너무 많습니다.", 429);
    const token = secret();
    this.tickets.set(digest(token), { session, expires: this.now() + 30_000 });
    return token;
  }
  authenticate(connection: string, ticket: string, close: () => void) {
    if (typeof ticket !== "string" || ticket.length > 128)
      throw new Error("인증이 필요합니다.");
    const key = digest(ticket),
      row = this.tickets.get(key);
    this.tickets.delete(key);
    if (!row || row.expires <= this.now() || !this.validSession(this.sessions.get(row.session)))
      throw new Error("접속 인증이 만료되었습니다.");
    const prior = this.connections.get(connection);
    if (prior && prior.session !== row.session) {
      prior.close();
      throw new Error("다시 연결해 주세요.");
    }
    this.connections.set(connection, { session: row.session, close });
    return this.require(connection);
  }
  require(connection: string) {
    const row = this.connections.get(connection),
      session = row && this.sessions.get(row.session);
    if (!this.validSession(session))
      throw new Error("authentication_required");
    return session!.owner;
  }
  disconnect(connection: string) {
    this.connections.delete(connection);
  }
  logout(session: string, keepConnection?: string) {
    const browser = this.sessions.get(session)?.owner;
    this.sessions.delete(session);
    this.save();
    for (const [id, c] of this.connections)
      if (c.session === session) {
        this.connections.delete(id);
        if (id !== keepConnection) c.close();
      }
    return browser;
  }
}
