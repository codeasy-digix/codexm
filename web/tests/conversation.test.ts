import { test } from "node:test";
import assert from "node:assert/strict";
import { chatTitle, type ChatThread, type ChatTurn } from "../imports/contracts/web";
import { searchText } from "../imports/contracts/conversation";
import { matchesRecent, searchConversations, transcriptPages, turnMarkdown, type Page } from "../server/conversation";
import { ChatCatalogCache } from "../server/catalog-cache";
import { CacheDatabase } from "../server/cache-database";

const turn = (n: number): ChatTurn => ({ id: String(n), status: "completed", items: [
  { id: "q" + n, type: "userMessage", content: [{ type: "text", text: "질문 " + n }] },
  { id: "hidden", type: "commandExecution", text: "excluded tool output" },
  { id: "a" + n, type: "agentMessage", text: "**reply** " + n },
] });
const page = (first: number, nextCursor?: string) => ({
  turns: Array.from({ length: 8 }, (_, i) => turn(first + i)), nextCursor,
});
const live = () => false;
const chat = (name: string, id = name): ChatThread => ({ id, name, status: { type: "idle" }, cwd: "/", updatedAt: 1 });

test("search follows only the pages needed for the latest ten exchanges, across both roles", async () => {
  let reads = 0;
  async function read(cursor: string) {
    reads++;
    if (!cursor) return page(19, "older");
    assert.equal(cursor, "older");
    return page(11, "ancient");
  }
  assert.equal(await matchesRecent(read, "질문 26", live), true);
  assert.equal(reads, 1);
  assert.equal(await matchesRecent(read, searchText("REPLY** 17"), live), true);
  assert.equal(await matchesRecent(read, searchText("질문 17".normalize("NFD")), live), true);
  assert.equal(await matchesRecent(read, "질문 16", live), false);
  assert.equal(await matchesRecent(read, "excluded tool output", live), false);
  assert.equal(reads, 9);
});

test("recent matches exclude titles and duplicates, preserve order, and stop after an in-flight page", async () => {
  async function* chats() {
    for (const id of ["reply", "a", "b", "a", "c"]) yield chat(id);
  }
  const visited: string[] = [], hits: string[] = [];
  let stopped = false;
  await searchConversations(chats(), "reply", id => async () => {
    visited.push(id);
    if (id === "c") stopped = true;
    return page(1, "next");
  }, () => stopped, batch => hits.push(...batch.threads.map(t => t.id)));
  assert.deepEqual(visited, ["a", "b", "c"]);
  assert.deepEqual(hits, ["a", "b"]);
  let count = 0;
  await matchesRecent(async () => { count++; stopped = true; return page(1, "next"); }, "nothing", () => count > 0);
  assert.equal(count, 1);
});

test("only visible titles (including unnamed fallback) lead the scoped catalog", async () => {
  const rows = [chat("Visible", "1"), { ...chat("other", "2"), preview: "visible" },
    { ...chat("", "3"), preview: "Visible fallback" }, chat("Visible private", "4")];
  const cache = new ChatCatalogCache(new CacheDatabase("/nonexistent-codexm-fixture"), async () => ({
    revision: "r", meta: { accounts: [], projects: [], defaultCwd: "/" },
    rows: rows.map((thread, position) => ({ thread, at: 4 - position, position })),
  }));
  const titles = await cache.read({ search: "visible", section: "chats", title_only: true },
    { id: "reader", owns: id => id !== "4" });
  assert.deepEqual(titles.threads.map(chatTitle), ["Visible", "Visible fallback"]);
});

test("transcript keeps visible inputs, steers, commentary, Markdown and attachments but no tool calls", async () => {
  const t = turn(1);
  t.items[0].content![0].text += "&#x20;";
  t.items.splice(1, 0, { id: "i", type: "agentMessage", phase: "commentary", text: "progress" });
  t.artifacts = [{ id: "file", name: "work.md", path: "/local/work.md", source: "workspace", mime: "text/markdown", size: 5, version: "1" }];
  const inputs = [{ id: "steer", text: "additional", observedTurnId: "1", afterItemId: "i", sentAt: 100, acceptedAt: 200 }];
  const result = turnMarkdown("chat", "https://example.org", t, inputs, {});
  assert.match(result, /질문 1 [\s\S]*progress[\s\S]*additional[\s\S]*\*\*reply\*\*/);
  assert.match(result, /https:\/\/example.org\/artifacts\/chat\/file/);
  assert.doesNotMatch(result, /commandExecution|excluded tool output|&#x20;|\/local\/work/);
  assert.equal(await matchesRecent(async () => ({ turns: [t], relayedInputs: inputs }), "additional", live), true);
});

test("a missing, repeated or cyclic page cannot produce a partial download", async () => {
  for (const next of [page(1, "stuck"), page(9), { turns: [] }]) {
    await assert.rejects(async () => {
      const read = async (cursor: string): Promise<Page> => cursor ? next : page(9, "stuck");
      for await (const _ of transcriptPages(read, live)) { /* drain */ }
    });
  }
});
