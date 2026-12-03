import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyChatSettings, parseChatSettings, updateChatSettings, type ChatSettingsPatch } from "../imports/contracts/chat-settings";

export function readChatDefaults(dir: string, principal: string) {
  const filename = join(dir, "chat-defaults", principal + ".json");
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 4096) throw new Error("invalid chat settings file");
    const saved = parseChatSettings(JSON.parse(readFileSync(filename, "utf8")));
    if (saved) return saved;
    throw new Error("invalid chat settings");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyChatSettings;
    throw error;
  }
}

export function saveChatDefaults(dir: string, principal: string, patch: ChatSettingsPatch) {
  const current = readChatDefaults(dir, principal);
  const next = updateChatSettings(current, patch, field => (current[field]?.revision ?? 0) + 1);
  const folder = join(dir, "chat-defaults");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const staged = join(folder, randomUUID() + ".next");
  try {
    writeFileSync(staged, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
    renameSync(staged, join(folder, principal + ".json"));
  } finally { rmSync(staged, { force: true }); }
  return next;
}
