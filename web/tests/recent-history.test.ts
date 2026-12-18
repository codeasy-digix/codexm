import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatThread, ChatTurn } from "../imports/contracts/web";
import { fitsHistoryWindow, historyWindowBytes, RecentHistory, transcriptBasis, updateTranscript } from "../imports/ui/recent-history";
import { ChatHistoryCache } from "../server/history-cache";
import type { CacheDatabase } from "../server/cache-database";

const thread: ChatThread = {
  id: "00000000-0000-4000-8000-000000000061", cwd: "/fixture", status: { type: "idle" }, updatedAt: 1,
};
const metadata = { thread, queue: [], pending: [] };
const turn = (id: string, text = id): ChatTurn => ({
  id, status: "completed", items: [{ id, type: "agentMessage", text }],
});

test("a Mongo head paints before native checks and reconciles against the live revision", async () => {
  const revision = "a".repeat(64);
  const saved = { thread: thread.id, revision, page: { turns: [turn("a"), turn("b")] } };
  const collection = { findOne: async () => saved };
  const cache = new ChatHistoryCache({ get: () => ({ collection: () => collection }) } as unknown as CacheDatabase);
  const preview = await cache.preview(thread.id);
  assert.deepEqual(preview?.turns, saved.page.turns);
  assert.equal(preview?.sync?.revision, revision);
  assert.equal(await cache.preview(thread.id.replace(/1$/, "2")), null);
  assert.equal(await cache.peek({ thread_id: thread.id }, async () => "b".repeat(64)), null);
  const live = await cache.read({ thread_id: thread.id, history_basis: transcriptBasis(preview!) }, async known => {
    assert.equal(known, revision);
    return { ...metadata, turns: [turn("a"), turn("c")] };
  });
  assert.deepEqual(live.turns?.map(item => item.id), ["c"]);
  assert.deepEqual(updateTranscript(preview!, live)?.turns.map(item => item.id), ["a", "c"]);
});

test("a warm transcript receives only changed turns and retains earlier pages", async () => {
  const cache = new ChatHistoryCache({ get: () => undefined } as unknown as CacheDatabase);
  const revision = "a".repeat(64);
  const old = await cache.read({ thread_id: thread.id, history_basis: { turns: [] } }, async () =>
    ({ ...metadata, turns: [turn("b"), turn("c")], nextCursor: "before-b", historyRevision: revision }));
  const previous = updateTranscript(undefined, old)!;
  const older = { ...previous, turns: [turn("a"), ...previous.turns], nextCursor: "before-a" };
  const params = { thread_id: thread.id, history_basis: transcriptBasis(older) };
  const same = await cache.read(params, async known => {
    assert.equal(known, revision);
    return { ...metadata, historyRevision: revision, historyUnchanged: true };
  });
  assert.equal(same.turns, undefined);
  assert.equal(same.relayedInputs, undefined);
  assert.equal(updateTranscript(older, same)?.turns, older.turns);

  const changed = await cache.read(params, async () => ({
    ...metadata, turns: [turn("b"), turn("c", "updated"), turn("d")], nextCursor: "before-b", historyRevision: "b".repeat(64),
  }));
  assert.deepEqual(changed.turns?.map(t => t.id), ["c", "d"]);
  assert.equal(updateTranscript(undefined, changed), undefined);
  const result = updateTranscript(older, changed)!;
  assert.deepEqual(result.turns.map(t => t.id), ["a", "b", "c", "d"]);
  assert.equal(result.turns[1], older.turns[1]);
  assert.equal(result.turns[2].items[0].text, "updated");
  assert.equal(result.nextCursor, "before-a");
});

test("a latest window beyond the cached transcript uses its new cursor", () => {
  const older = { turns: [turn("a")], nextCursor: "before-a" };
  const next = updateTranscript(older, { ...metadata, turns: [turn("z")], nextCursor: "before-z" });
  assert.deepEqual(next?.turns.map(t => t.id), ["z"]);
  assert.equal(next?.nextCursor, "before-z");
});

test("revisited transcripts are retained within the browser memory cap", () => {
  const memory = new RecentHistory();
  const page = { turns: [turn("a")] };
  for (let i = 0; i < 12; i++) memory.retain(String(i), page);
  memory.retain("0", memory.peek("0")!);
  memory.retain("12", page);
  assert.equal(memory.peek("1"), undefined);
  assert.equal(memory.peek("0"), page);
  memory.clear();
  assert.equal(memory.peek("0"), undefined);
});

test("prefetch reads a cold latest page, keeps a fresh revision, and returns only changed turns", async () => {
  const cache = new ChatHistoryCache({ get: () => undefined } as unknown as CacheDatabase);
  let revision = "a".repeat(64);
  let turns = [turn("a")];
  let reads = 0;
  const nativeVersion = async () => revision;
  const nativePage = async () => {
    reads++;
    return { turns, historyRevision: revision, nextCursor: null };
  };
  const request = { thread_id: thread.id };
  const cold = await cache.prefetch(request, nativeVersion, nativePage);
  assert.deepEqual(cold?.turns.map(item => item.id), ["a"]);
  const warmRequest = { ...request, history_basis: transcriptBasis(cold!) };
  const warm = await cache.prefetch(warmRequest, nativeVersion, nativePage);
  assert.equal(warm?.sync?.unchanged, true);
  assert.equal(reads, 1);

  revision = "b".repeat(64);
  turns = [...turns, turn("b")];
  const changed = await cache.prefetch(warmRequest, nativeVersion, nativePage);
  assert.deepEqual(changed?.turns.map(item => item.id), ["b"]);
  assert.deepEqual(changed?.sync?.order?.map(item => item.id), ["a", "b"]);
  assert.equal(reads, 2);
  assert.equal(await cache.prefetch(request, async () => null, nativePage), null);
  assert.equal(reads, 2);
});

test("moving latest pages stay bounded and retain an exact cursor into older history", () => {
  let page;
  for (let end = 8; end <= 150; end++) {
    const turns = Array.from({ length: 8 }, (_, k) => turn(String(end - 8 + k)));
    page = updateTranscript(page, { ...metadata, turns, nextCursor: "before-" + turns[0].id })!;
    assert.ok(fitsHistoryWindow(page));
    assert.equal(page.nextCursor, "before-" + page.turns[0].id);
  }
  assert.equal(fitsHistoryWindow({ turns: [turn("big", "x".repeat(historyWindowBytes))] }), false);
});

test("oversized prefetches leave the data available to a foreground read", async () => {
  const cache = new ChatHistoryCache({ get: () => undefined } as unknown as CacheDatabase);
  const revision = "b".repeat(64);
  const page = { turns: [turn("big", "x".repeat(300_000))], historyRevision: revision };
  assert.equal(await cache.prefetch({ thread_id: thread.id }, async () => revision, async () => page), null);
  const foreground = await cache.read({ thread_id: thread.id }, async () => ({ ...metadata, ...page }));
  assert.equal(foreground.turns?.[0].items[0].text?.length, 300_000);
});
