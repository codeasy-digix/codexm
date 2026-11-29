import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { webAdmin } from "../server/auth";
import { CacheDatabase } from "../server/cache-database";
import { ChatCatalogCache } from "../server/catalog-cache";
import { WebChatOwnership } from "../server/ownership";

const ids = Array.from({ length: 6 }, (_, n) => `00000000-0000-4000-8000-00000000000${n + 1}`);
const member = "a".repeat(64);

test("legacy history, new member chats, and cached catalog pages stay separate across restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-ownership-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let reads = 0;
  const store = new WebChatOwnership(dir, async () => { reads++; return ids.slice(0, 2); });
  await Promise.all([store.ready(), store.ready()]);
  assert.equal(reads, 1);
  const root = join(dir, "ownership-v1");
  for (const [id, principal] of [[ids[2], member], [ids[3], webAdmin], [ids[4], member]]) {
    writeFileSync(join(root, id), principal);
  }
  const restarted = new WebChatOwnership(dir, async () => { throw new Error("existing map was recaptured"); });
  await restarted.ready();
  assert.deepEqual(ids.filter(id => restarted.owns(webAdmin, id)), [ids[0], ids[1], ids[3]]);
  assert.deepEqual(ids.filter(id => restarted.owns(member, id)), [ids[2], ids[4]]);
  assert.equal(restarted.owns("b".repeat(64), ids[2]), false);
  assert.equal(restarted.owns(member, "../legacy.json"), false);
  const meta = { accounts: [], projects: [], defaultCwd: "/fixture" };
  const rows = ids.map((id, n) => ({
    at: 40 - n, position: n,
    thread: { id, cwd: "/fixture", updatedAt: 40 - n, name: `fixture ${n}`,
      status: { type: "notLoaded" as const }, pinned: n !== 4, archived: n === 1 },
  }));
  const cache = new ChatCatalogCache(new CacheDatabase(dir), async () => ({ revision: "fixture", meta, rows }));
  const scope = (principal: string) => ({ id: principal, owns: (id: string) => restarted.owns(principal, id) });
  const adminPage = await cache.read({ limit: 1 }, scope(webAdmin));
  assert.deepEqual(adminPage.threads.map(chat => chat.id), [ids[0]]);
  assert.deepEqual(adminPage.pinned.map(chat => chat.id), [ids[0], ids[3]]);
  assert.equal(adminPage.total, 2);
  assert.ok(adminPage.nextCursor);
  await assert.rejects(cache.read({ cursor: adminPage.nextCursor }, scope(member)));
  assert.deepEqual((await cache.read({ archived: true }, scope(webAdmin))).threads.map(chat => chat.id), [ids[1]]);
  assert.equal((await cache.read({ archived: true }, scope(member))).total, 0);
  assert.equal((await cache.read({ search: "fixture 3" }, scope(member))).total, 0);
  const memberPage = await cache.read({}, scope(member));
  assert.deepEqual(memberPage.threads.map(chat => chat.id), [ids[2], ids[4]]);
  assert.deepEqual(memberPage.pinned.map(chat => chat.id), [ids[2]]);
  assert.equal(memberPage.total, 2);
  unlinkSync(join(root, "legacy.json"));
  await assert.rejects(new WebChatOwnership(dir, async () => ids).ready());
});

test("an invalid legacy snapshot never grants access or triggers another migration", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-ownership-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "ownership-v1");
  mkdirSync(root);
  writeFileSync(join(root, "legacy.json"), "null");
  let scanned = false;
  const store = new WebChatOwnership(dir, async () => { scanned = true; return ids; });
  await assert.rejects(store.ready());
  assert.equal(scanned, false);
  assert.equal(store.owns(webAdmin, ids[0]), false);
});
