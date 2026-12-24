import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chatSettingFields, emptyChatSettings, parseChatSettings, parseChatSettingsPatch, updateChatSettings, type ChatSettings, type ChatSettingsPatch } from "../imports/contracts/chat-settings";
import { chatIdFromPath } from "../imports/contracts/web";

// One atomic write for the complete selection instead of an fsync per chat.
// Only existing IDs are affected. A later individual save acknowledges that
// chat's batch, so it wins even if subsequent batches skip the busy chat.
type AccountChoice = { value: string; revision: number; batch: string };
type Choices = Record<string, AccountChoice>;
let cachedChoices: { file: string; stamp: string; choices: Choices } | undefined;
const choicesPath = (dir: string, principal: string) => join(dir, "chat-idle-accounts", principal + ".json");
const maxChoiceBytes = 16 * 1024 * 1024;

function readChoices(file: string): Choices {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o077n) || stat.size > maxChoiceBytes) throw new Error("invalid account selections");
    const stamp = [stat.ino, stat.mtimeNs, stat.size].join("-");
    if (cachedChoices?.file === file && cachedChoices.stamp === stamp) return cachedChoices.choices;
    const choices: Choices = JSON.parse(readFileSync(file, "utf8"));
    if (!choices || typeof choices !== "object" || Array.isArray(choices)) throw new Error("invalid account selections");
    for (const [id, cell] of Object.entries(choices)) {
      if (!id || chatIdFromPath("/chat/" + id) !== id || !cell?.batch || typeof cell.batch !== "string" ||
          !Number.isSafeInteger(cell.revision) || cell.revision < 0 || !parseChatSettingsPatch({ account: cell.value })?.account)
        throw new Error("invalid account selection");
    }
    cachedChoices = { file, stamp, choices };
    return choices;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function readSettings(filename: string, choice?: AccountChoice): ChatSettings {
  let settings = emptyChatSettings;
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 4096) throw new Error("invalid chat settings file");
    const raw = JSON.parse(readFileSync(filename, "utf8"));
    const saved = parseChatSettings(raw);
    if (!saved) throw new Error("invalid chat settings");
    if (!choice || raw.accountBatch === choice.batch) return saved;
    settings = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return choice ? { ...settings, account: { value: choice.value, revision: choice.revision } } : settings;
}

function writeSettings(filename: string, next: object) {
  const data = JSON.stringify(next);
  if (Buffer.byteLength(data) > maxChoiceBytes) throw new Error("account selection is too large");
  const folder = dirname(filename);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const staged = join(folder, randomUUID() + ".next");
  try {
    writeFileSync(staged, data, { flag: "wx", mode: 0o600, flush: true });
    renameSync(staged, filename);
  } finally { rmSync(staged, { force: true }); }
}

export function readChatDefaults(dir: string, principal: string) {
  return readSettings(join(dir, "chat-defaults", principal + ".json"));
}

export function saveChatDefaults(dir: string, principal: string, patch: ChatSettingsPatch) {
  const current = readChatDefaults(dir, principal);
  const next = updateChatSettings(current, patch, field => (current[field]?.revision ?? 0) + 1);
  writeSettings(join(dir, "chat-defaults", principal + ".json"), next);
  return next;
}

export function saveIdleAccounts(dir: string, principal: string, ids: string[], account: string) {
  if (!parseChatSettingsPatch({ account })?.account) throw new Error("invalid account");
  if (!ids.length) return;
  const file = choicesPath(dir, principal);
  const choices = { ...readChoices(file) };
  const revision = readChatDefaults(dir, principal).account?.revision ?? 0;
  const batch = randomUUID();
  for (const id of ids) {
    if (!id || chatIdFromPath("/chat/" + id) !== id) throw new Error("invalid thread");
    choices[id] = { value: account, revision, batch };
  }
  writeSettings(file, choices);
  cachedChoices = undefined;
}

export function readThreadSettings(dir: string, principal: string, thread: string) {
  return readSettings(join(dir, "chat-settings-v1", principal, thread + ".json"), readChoices(choicesPath(dir, principal))[thread]);
}

export function saveThreadSettings(dir: string, principal: string, thread: string,
  change: { patch: ChatSettingsPatch } | { legacy: ChatSettings }) {
  const filename = join(dir, "chat-settings-v1", principal, thread + ".json");
  const choice = readChoices(choicesPath(dir, principal))[thread];
  const current = readSettings(filename, choice);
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
  const next = updateChatSettings(current, patch, field => defaults[field]?.revision ?? 0);
  writeSettings(filename, choice ? { ...next, accountBatch: choice.batch } : next);
  return next;
}
