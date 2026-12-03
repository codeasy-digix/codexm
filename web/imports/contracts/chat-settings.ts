import type { TurnSelection } from "./web";

export type ChatSettingValues = TurnSelection & { account: string };
export type ChatSettingsPatch = Partial<ChatSettingValues>;
export type ChatSetting = keyof ChatSettingValues;
export type ChatSettings = {
  [Field in ChatSetting]?: { value: ChatSettingValues[Field]; revision: number };
};

export const chatSettingFields = ["account", "model", "effort", "fast"] as const;
export const emptyChatSettings: ChatSettings = {};

function validSetting(field: ChatSetting, value: unknown): boolean {
  if (field === "fast") return typeof value === "boolean";
  if (typeof value !== "string") return false;
  if (value === "") return true;
  if (field === "account") return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
  return value.length <= 200 && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

export function parseChatSettingsPatch(input: unknown): ChatSettingsPatch | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const entries = Object.entries(input);
  if (!entries.length || entries.some(([key, value]) =>
    !chatSettingFields.includes(key as ChatSetting) || !validSetting(key as ChatSetting, value))) return null;
  return Object.fromEntries(entries);
}

export function parseChatSettings(input: unknown): ChatSettings | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const settings: ChatSettings = {};
  for (const field of chatSettingFields) {
    const cell = (input as Record<string, unknown>)[field];
    if (cell === undefined) continue;
    if (!cell || typeof cell !== "object" || !("value" in cell) || !validSetting(field, cell.value) ||
      !("revision" in cell) || typeof cell.revision !== "number" ||
      !Number.isSafeInteger(cell.revision) || cell.revision < 0) return null;
    Object.assign(settings, { [field]: { value: cell.value, revision: cell.revision } });
  }
  return settings;
}

export function updateChatSettings(settings: ChatSettings, patch: ChatSettingsPatch, revision: (field: ChatSetting) => number) {
  const next = { ...settings };
  for (const field of chatSettingFields) {
    if (patch[field] === undefined) continue;
    Object.assign(next, { [field]: { value: patch[field], revision: revision(field) } });
  }
  return next;
}

export function effectiveChatSettings(defaults: ChatSettings, local: ChatSettings): ChatSettingsPatch {
  const values: ChatSettingsPatch = {};
  for (const field of chatSettingFields) {
    const shared = defaults[field];
    const edited = local[field];
    // A bulk change supersedes earlier chat selections for this field only.
    const active = edited?.revision === (shared?.revision ?? 0) ? edited : shared;
    if (active) Object.assign(values, { [field]: active.value });
  }
  return values;
}
