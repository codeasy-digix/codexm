import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountReads } from "../imports/ui/account-reads";

test("switching chats shares pending reads until a confirmed login changes", async () => {
  const reads = new AccountReads<number>(60_000);
  let calls = 0;
  const load = async () => ++calls;
  const initial = reads.read("a", undefined, load);
  assert.equal(reads.read("a", 4, load), initial);
  assert.equal(await initial, 1);
  assert.equal(await reads.read("b", undefined, load), 2);
  assert.equal(await reads.read("a", undefined, load), 1);
  assert.equal(reads.peek("a", 5), undefined);
  assert.equal(await reads.read("a", 5, load), 3);
  assert.equal(await reads.read("a", 5, load, true), 4);
  for (const name of ["b", "c", "d", "e", "f"]) await reads.read(name, 1, load);
  assert.equal(reads.peek("a"), undefined);
});

test("temporary and failed responses expire and a slow reply cannot undo a new login", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const reads = new AccountReads<string>(1200, value => value !== "loading");
  await reads.read("a", 1, async () => "loading");
  assert.equal(reads.peek("a"), undefined);
  await assert.rejects(reads.read("a", 1, async () => { throw new Error("offline"); }));
  let finish!: (value: string) => void;
  const old = reads.read("a", 1, () => new Promise(resolve => { finish = resolve; }));
  await reads.read("a", 2, async () => "new");
  finish("stale");
  await old;
  assert.equal(reads.peek("a"), "new");
  t.mock.timers.tick(1200);
  assert.equal(reads.peek("a"), undefined);
});
