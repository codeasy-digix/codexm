import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chatSettingFields, emptyChatSettings, parseChatSettings, updateChatSettings, type ChatSettings, type ChatSettingsPatch } from "../imports/contracts/chat-settings";

function readSettings(filename: string): ChatSettings {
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

function writeSettings(filename: string, next: ChatSettings) {
  const folder = dirname(filename);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const staged = join(folder, randomUUID() + ".next");
  try {
    writeFileSync(staged, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
    renameSync(staged, filename);
  } finally { rmSync(staged, { force: true }); }
  return next;
}

export function readChatDefaults(dir: string, principal: string) {
  return readSettings(join(dir, "chat-defaults", principal + ".json"));
}

export function saveChatDefaults(dir: string, principal: string, patch: ChatSettingsPatch) {
  const current = readChatDefaults(dir, principal);
  const next = updateChatSettings(current, patch, field => (current[field]?.revision ?? 0) + 1);
  return writeSettings(join(dir, "chat-defaults", principal + ".json"), next);
}

export function readThreadSettings(dir: string, principal: string, thread: string) {
  return readSettings(join(dir, "chat-settings-v1", principal, thread + ".json"));
}

export function saveThreadSettings(dir: string, principal: string, thread: string,
  change: { patch: ChatSettingsPatch } | { legacy: ChatSettings }) {
  const filename = join(dir, "chat-settings-v1", principal, thread + ".json");
  const current = readSettings(filename);
  const defaults = readChatDefaults(dir, principal);
  let patch: ChatSettingsPatch;
  if ("patch" in change) {
    patch = change.patch;
  } else {
    patch = {};
    for (const field of chatSettingFields) {
      const value = change.legacy[field];
      // Earlier browser choices fill empty fields and respect any bulk reset.
      if (!current[field] && value?.revision === (defaults[field]?.revision ?? 0)) {
        Object.assign(patch, { [field]: value.value });
      }
    }
  }
  if (!Object.keys(patch).length) return current;
  return writeSettings(filename, updateChatSettings(current, patch, field => defaults[field]?.revision ?? 0));
}
