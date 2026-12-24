import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { effectiveChatSettings, parseChatSettingsPatch, updateChatSettings } from "../imports/contracts/chat-settings";
import { inheritTurnSelection, resolveTurnSelection, type ChatModel, type ChatThread } from "../imports/contracts/web";
import { readChatDefaults, readThreadSettings, saveChatDefaults, saveIdleAccounts, saveThreadSettings } from "../server/chat-defaults";

test("idle account changes are scoped, survive reads and yield to later personal edits or bulk resets", () => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-idle-settings-"));
  const ids = Array.from({ length: 1500 }, (_, n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0"));
  const [first, second, busy, future] = ids;
  const view = (id: string) => effectiveChatSettings(readChatDefaults(dir, "owner"), readThreadSettings(dir, "owner", id));
  try {
    const defaults = saveChatDefaults(dir, "owner", { account: "global", effort: "high" });
    saveThreadSettings(dir, "owner", first, { patch: { account: "old", model: "alpha", fast: true } });
    saveThreadSettings(dir, "owner", busy, { patch: { account: "running" } });
    saveIdleAccounts(dir, "owner", [first, second, ...ids.slice(4)], "beta");
    assert.deepEqual(readChatDefaults(dir, "owner"), defaults);
    assert.deepEqual(view(first), { account: "beta", model: "alpha", effort: "high", fast: true });
    assert.equal(view(busy).account, "running");
    assert.equal(view(future).account, "global");
    assert.equal(view(ids.at(-1)!).account, "beta");
    assert.deepEqual(readThreadSettings(dir, "member", first), {});
    saveThreadSettings(dir, "owner", second, { legacy: { account: { value: "old-browser", revision: 1 } } });
    assert.equal(view(second).account, "beta");
    saveThreadSettings(dir, "owner", first, { patch: { account: "individual" } });
    saveThreadSettings(dir, "owner", first, { patch: { effort: "max" } });
    saveIdleAccounts(dir, "owner", [second], "gamma");
    assert.equal(view(first).account, "individual");
    assert.equal(view(second).account, "gamma");
    saveIdleAccounts(dir, "owner", [first], "new");
    assert.deepEqual(view(first), { account: "new", model: "alpha", effort: "max", fast: true });
    saveChatDefaults(dir, "owner", { account: "reset" });
    assert.equal(view(first).account, "reset");
    assert.equal(view(second).account, "reset");
    assert.throws(() => saveIdleAccounts(dir, "owner", [first, "../bad-id"], "other"));
    assert.equal(view(first).account, "reset");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("saved chat settings merge fields for one login and chat and respect bulk resets", () => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-chat-settings-"));
  const principal = "owner", thread = "first-chat";
  const saved = () => readThreadSettings(dir, principal, thread);
  const effective = () => effectiveChatSettings(readChatDefaults(dir, principal), saved());
  try {
    const legacy = updateChatSettings({}, { account: "old-login", model: "chat-model", effort: "high" }, () => 0);
    saveChatDefaults(dir, principal, { account: "bulk-login" });
    saveThreadSettings(dir, principal, thread, { legacy });
    assert.deepEqual(effective(), { account: "bulk-login", model: "chat-model", effort: "high" });
    saveThreadSettings(dir, principal, thread, { patch: { effort: "medium", fast: true } });
    saveThreadSettings(dir, principal, thread, { patch: { account: "chosen-login" } });
    // A second browser with an older local value cannot overwrite a saved one.
    saveThreadSettings(dir, principal, thread, { legacy });
    assert.deepEqual(effective(), { account: "chosen-login", model: "chat-model", effort: "medium", fast: true });
    assert.deepEqual(readThreadSettings(dir, "member", thread), {});
    assert.deepEqual(readThreadSettings(dir, principal, "other-chat"), {});
    saveChatDefaults(dir, principal, { effort: "high" });
    assert.equal(effective().effort, "high");
    saveThreadSettings(dir, principal, thread, { patch: { effort: "medium" } });
    assert.deepEqual(effective(), { account: "chosen-login", model: "chat-model", effort: "medium", fast: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bulk setting supersedes only earlier selections of that field", () => {
  const local = updateChatSettings({}, { account: "first", model: "chat-model", effort: "high", fast: true }, () => 0);
  const bulk = updateChatSettings({}, { account: "second", fast: false }, () => 1);
  assert.deepEqual(effectiveChatSettings(bulk, local), {
    account: "second", fast: false, model: "chat-model", effort: "high",
  });
  const later = updateChatSettings(local, { account: "first", fast: true }, field => bulk[field]?.revision ?? 0);
  assert.deepEqual(effectiveChatSettings(bulk, later), { account: "first", model: "chat-model", effort: "high", fast: true });
  const reapplied = updateChatSettings(bulk, { account: "second", model: "" }, field => (bulk[field]?.revision ?? 0) + 1);
  assert.deepEqual(effectiveChatSettings(reapplied, later), { account: "second", model: "", effort: "high", fast: true });
});

test("bulk settings accept explicit inherit and off but reject fields outside the picker", () => {
  assert.deepEqual(parseChatSettingsPatch({ account: "", model: "", effort: "", fast: false }),
    { account: "", model: "", effort: "", fast: false });
  for (const patch of [{}, { fast: "on" }, { account: "../login" }, { model: "model\n" }, { owner: "other" }]) {
    assert.equal(parseChatSettingsPatch(patch), null);
  }
});

test("compatible choices keep the chat effort, and unavailable options fall back without changing preferences", () => {
  const chat: ChatThread = { id: "fixture", cwd: "/fixture", status: { type: "idle" }, updatedAt: 0,
    model: "original", reasoningEffort: "high" };
  const models: ChatModel[] = [
    { model: "original", displayName: "Original", isDefault: true, defaultEffort: "medium", efforts: ["medium", "high"], fast: true },
    { model: "other", displayName: "Other", isDefault: false, defaultEffort: "medium", efforts: ["medium"] },
  ];
  const selection = { ...inheritTurnSelection, model: "original", fast: true };
  const compatible = resolveTurnSelection(chat, models, selection);
  assert.equal(compatible.inheritedModel?.model, "original");
  assert.equal(compatible.compatibleInheritedEffort, "high");
  assert.equal(compatible.effort, "high");
  assert.equal(compatible.fast, true);
  const other = resolveTurnSelection(chat, [{ ...models[1], isDefault: true }], selection);
  assert.equal(other.inheritedModel?.model, "other");
  assert.equal(other.compatibleInheritedEffort, "medium");
  assert.equal(other.selectedModel?.model, "other");
  assert.equal(other.modelFallback, true);
  assert.equal(other.inheritedEffort, "high");
  assert.equal(other.effort, "medium");
  assert.equal(other.fast, false);
  assert.equal(other.effortFallback, true);
  assert.equal(other.fastFallback, true);
  assert.equal(resolveTurnSelection(chat, models, selection).selectedModel?.model, "original");
  const loading = resolveTurnSelection(chat, [], { ...selection, effort: "xhigh" });
  assert.equal(loading.selectedModel, undefined);
  assert.equal(loading.effort, "xhigh");
  assert.equal(loading.modelFallback, false);
});
