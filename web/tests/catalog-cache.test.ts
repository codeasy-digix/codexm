import assert from "node:assert/strict";
import { test } from "node:test";
import { CacheDatabase } from "../server/cache-database";
import { ChatCatalogCache } from "../server/catalog-cache";

const ids = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
const meta = { accounts: [], projects: [], defaultCwd: "/workspace" };
const rows = ids.map((id, index) => ({
  at: 40 - index * 10, position: 1 - index,
  thread: { id, cwd: "/workspace", updatedAt: 40 - index * 10, status: { type: "notLoaded" },
    pinned: index < 2, archived: index === 2 },
}));

test("idle account targets include other pages and archives but only for a registered account and owner", async () => {
  const cache = new ChatCatalogCache(new CacheDatabase("/nonexistent-codexm-fixture"), async cursor => ({
    revision: "all", meta: { ...meta, accounts: [{ name: "work", default: true }] },
    rows: cursor ? rows.slice(1) : rows.slice(0, 1), nextCursor: cursor ? undefined : "next",
  }));
  assert.deepEqual(await cache.accountTargets("work", id => id !== ids[1]), [ids[0], ids[2]]);
  await assert.rejects(cache.accountTargets("removed", () => true));
});

test("matching cached pages stay available and consistent during an incomplete refresh", async () => {
  const requests: string[] = [];
  let nextPage: (() => void) | undefined;
  let revision = "one";
  const cache = new ChatCatalogCache(new CacheDatabase("/nonexistent-codexm-fixture"), async cursor => {
    requests.push(cursor);
    if (!cursor) return { revision, meta, rows: rows.slice(0, 1), nextCursor: revision + ".1" };
    if (revision === "two") {
      await new Promise<void>(resolve => { nextPage = resolve; });
      return { revision: "changed", rows: rows.slice(1) };
    }
    return { revision, rows: rows.slice(1) };
  });
  const first = await cache.read({ limit: 1 });
  assert.deepEqual(requests, ["", "one.1"]);
  assert.deepEqual(first.threads.map(chat => chat.id), [ids[0]]);
  assert.deepEqual(first.pinned.map(chat => chat.id), [ids[1], ids[0]]);
  assert.deepEqual((await cache.read({ limit: 1, cursor: first.nextCursor })).threads.map(chat => chat.id), [ids[1]]);
  assert.deepEqual((await cache.read({ archived: true })).threads.map(chat => chat.id), [ids[2]]);

  revision = "two";
  const refresh = cache.refresh(true);
  const expected = assert.rejects(refresh, /갱신됐습니다/);
  assert.equal(cache.refresh(), refresh);
  assert.deepEqual(await cache.read({ limit: 1 }), first);
  assert.equal(requests.length, 4);
  nextPage!();
  await expected;
  assert.deepEqual(await cache.read({ limit: 1 }), first);
});

test("requests during the cooldown share a trailing capture and cached reads can continue", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let revision = 0;
  let nativeRows = rows;
  const cache = new ChatCatalogCache(new CacheDatabase("/nonexistent-codexm-fixture"), async () => ({
    revision: String(++revision), meta, rows: nativeRows,
  }));
  const first = await cache.read({ limit: 1 });
  nativeRows = rows.map((row, index) => ({
    ...row, thread: { ...row.thread, name: index === 0 ? "renamed in the native catalog" : "" },
  }));
  const refresh = cache.refresh();
  assert.equal(cache.refresh(), refresh);
  assert.deepEqual(await cache.read({ limit: 1 }), first);
  t.mock.timers.tick(11_999);
  assert.equal(revision, 1);
  t.mock.timers.tick(1);
  await refresh;
  assert.equal(revision, 2);
  assert.equal((await cache.read({ limit: 1 })).threads[0].name, "renamed in the native catalog");
});

test("sidebar pages have bounded pins, bidirectional cursors and principal-scoped counts", async () => {
  const all = Array.from({ length: 160 }, (_, n) => ({
    at: 160 - Math.floor(n / 2), position: Math.floor((159 - n) / 2),
    thread: { id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"),
      name: "thread " + n, cwd: "/workspace", preview: "a".repeat(1000) + "needle",
      updatedAt: 1, status: { type: "idle" }, pinned: true },
  }));
  const cache = new ChatCatalogCache(new CacheDatabase("/nonexistent-codexm-fixture"), async () => ({
    revision: "pins", meta, rows: all,
  }));
  for (const section of ["pinned", "chats"]) {
    const query = { section, search: "needle" };
    const first = await cache.read(query);
    assert.equal(first.threads.length, 50);
    assert.equal(first.threads[0].preview!.length, 180);
    assert.equal(first.pinnedCount, all.length);
    assert.deepEqual(first.pinned, []);
    const second = await cache.read({ ...query, cursor: first.nextCursor });
    const back = await cache.read({ ...query, cursor: second.previousCursor });
    assert.deepEqual(back, first);
    assert.equal(new Set([...first.threads, ...second.threads].map(t => t.id)).size, 100);
    const member = { id: "member", owns: (id: string) => id === all[8].thread.id };
    assert.equal((await cache.read(query, member)).pinnedCount, 1);
    await assert.rejects(cache.read({ ...query, cursor: first.nextCursor }, member));
  }
});
