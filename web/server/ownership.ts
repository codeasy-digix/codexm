import { mkdirSync, readdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chatIdFromPath } from "../imports/contracts/web";
import { webAdmin } from "./auth";

export const webThreadMethods = new Set([
  "web.history", "web.items", "web.item", "web.activity", "web.thread", "web.send", "web.sendStatus",
  "web.interrupt", "web.exit", "web.resume", "web.queueUpdate", "web.queueCancel", "web.queuePause", "web.queueResume", "web.pin",
  "web.move", "web.archive", "web.delete", "web.pending", "web.respond", "web.guiRelayStatus",
  "web.skills", "web.artifacts", "web.artifactRegister", "web.goalChange", "web.rename", "web.fork",
  "web.review", "web.compact",
]);

export const webMemberMethods = new Set([
  "web.catalog", "web.models", "web.create", "web.thread", "web.history", "web.items", "web.item",
  "web.activity", "web.send", "web.sendStatus", "web.interrupt", "web.exit", "web.resume", "web.queueUpdate", "web.queueCancel",
  "web.queuePause", "web.queueResume", "web.pin", "web.archive", "web.delete", "web.pending", "web.artifacts",
  "web.rename", "web.fork", "web.compact",
]);

export const assignedChatMethods = new Set([
  "web.catalog", "web.models", "web.thread", "web.history", "web.items", "web.item", "web.activity",
  "web.send", "web.sendStatus", "web.interrupt", "web.resume", "web.pending", "web.artifacts",
  "web.queueUpdate", "web.queueCancel",
]);

export class WebChatOwnership {
  private legacy?: Set<string>;
  private starting?: Promise<void>;
  private readonly owners = new Map<string, string>();

  constructor(private readonly dir: string, private readonly inventory: () => Promise<unknown>,
    private readonly native?: { owns: (thread: string) => boolean | undefined; refresh: () => Promise<void> }) {}

  ready(): Promise<void> {
    if (this.legacy) return Promise.resolve();
    return this.starting ??= this.load().finally(() => { this.starting = undefined; });
  }

  private readLegacy(path: string) {
    let text: string;
    try { text = readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    return this.validateInventory(JSON.parse(text));
  }

  private validateInventory(value: unknown) {
    if (!Array.isArray(value) || value.some(id => typeof id !== "string" ||
      chatIdFromPath("/chat/" + id) !== id || !id)) throw new Error("기존 채팅 소유권 목록을 확인할 수 없습니다.");
    return new Set<string>(value);
  }

  private async load() {
    const root = join(this.dir, "ownership-v1");
    const path = join(root, "legacy.json");
    this.legacy = this.readLegacy(path);
    if (this.legacy) return;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (readdirSync(root).some(name => chatIdFromPath("/chat/" + name) === name)) {
      this.legacy = this.readLegacy(path);
      if (this.legacy) return;
      throw new Error("기존 채팅 소유권 파일이 손실되었습니다.");
    }
    const legacy = this.validateInventory(await this.inventory());
    const draft = join(root, "." + randomUUID());
    writeFileSync(draft, JSON.stringify([...legacy]), { flag: "wx", mode: 0o600 });
    try {
      // The first completed inventory is immutable across later restarts.
      linkSync(draft, path);
      this.legacy = legacy;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      this.legacy = this.readLegacy(path);
      if (!this.legacy) throw new Error("기존 채팅 소유권을 읽을 수 없습니다.");
    } finally { unlinkSync(draft); }
  }

  private permission(principal: string, value: unknown): boolean | undefined {
    if (!this.legacy || typeof value !== "string") return false;
    const thread = chatIdFromPath("/chat/" + value);
    if (!thread || value.toLowerCase() !== thread) return false;
    let owner = this.owners.get(thread);
    if (!owner) {
      try { owner = readFileSync(join(this.dir, "ownership-v1", thread), "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || principal !== webAdmin) return false;
        // The snapshot covers pre-upgrade history. A verified native catalog
        // row covers local chats opened later by the desktop or CLI.
        return this.legacy.has(thread) ? true : this.native?.owns(thread);
      }
      if (owner !== webAdmin && !/^[0-9a-f]{64}$/.test(owner)) return false;
      this.owners.set(thread, owner);
    }
    return owner === principal;
  }

  owns(principal: string, value: unknown, assigned?: string) {
    if (assigned) return value === assigned;
    return this.permission(principal, value) === true;
  }

  async permits(principal: string, value: unknown, assigned?: string) {
    if (assigned) return value === assigned;
    await this.ready();
    const current = this.permission(principal, value);
    if (current !== undefined || !this.native) return current === true;
    await this.native.refresh().catch(() => {});
    return this.owns(principal, value);
  }
}
