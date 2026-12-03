import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveChatSettings, parseChatSettingsPatch, updateChatSettings } from "../imports/contracts/chat-settings";
import { inheritTurnSelection, resolveTurnSelection, type ChatModel, type ChatThread } from "../imports/contracts/web";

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

test("selecting another model does not replace a chat's effort with the model default", () => {
  const chat: ChatThread = { id: "fixture", cwd: "/fixture", status: { type: "idle" }, updatedAt: 0,
    model: "original", reasoningEffort: "high" };
  const models: ChatModel[] = [
    { model: "original", displayName: "Original", isDefault: true, defaultEffort: "medium", efforts: ["medium", "high"], fast: true },
    { model: "other", displayName: "Other", isDefault: false, defaultEffort: "medium", efforts: ["medium"] },
  ];
  const selection = { ...inheritTurnSelection, model: "other", fast: true };
  const resolved = resolveTurnSelection(chat, models, selection);
  assert.equal(resolved.effort, "high");
  assert.equal(resolved.efforts.includes(resolved.effort), false);
  assert.equal(resolveTurnSelection(chat, [], { ...selection, effort: "xhigh" }).effort, "xhigh");
});
