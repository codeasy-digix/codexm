import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const fixture = process.env.CODEXM_CHAT_GUI_FIXTURE;
const url = process.env.CODEXM_WEB_TEST_URL;
test.skip(!fixture || !url || process.env.CODEXM_WEB_TEST_MODE !== "memory", "isolated memory fixture required");

test("browsing long transcripts and catalogs releases previous pages", async ({ page, context }) => {
  test.setTimeout(180_000);
  const f = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(process.env.CODEXM_CHAT_GUI_BINARY!, ["--config", f.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: f.home },
  });
  const response = await context.request.post(url! + "/auth/exchange", { headers: { Origin: url! },
    data: { token: readFileSync(join(f.state, "access"), "utf8").trim() } });
  expect(response.status()).toBe(200);
  await page.goto(url!);
  await expect(page.locator("[data-chat-thread]").first()).toBeVisible();
  // Feed the real UI deterministic pages at its read boundary. Generate on demand
  // so the measurement does not include the fixture retaining a whole catalog.
  await page.evaluate(({ ids, cwd }) => {
    const meteor = (window as any).Meteor, apply = meteor.apply;
    const rows = (i: number) => ({ id: ids[i] ?? "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
      name: "Catalog " + i, cwd, updatedAt: 10000 - i, status: { type: "idle" } });
    meteor.apply = function (method: string, args: any[], options: any, cb: any) {
      const result = (value: unknown) => queueMicrotask(() => cb(null, value));
      if (method === "codexm.cachedHistory" || method === "codexm.prefetchHistory") return result(null);
      if (method !== "codexm.call") return apply.call(this, method, args, options, cb);
      const [name, p] = args;
      if (name === "web.catalog") {
        const offset = Number(p.cursor || 0);
        return result({ total: 1500, threads: Array.from({ length: 50 }, (_, i) => rows(offset + i)),
          pinned: [], pinnedCount: 0, nextCursor: offset + 50 < 1500 ? String(offset + 50) : null,
          accounts: [], projects: [], defaultCwd: cwd });
      }
      if (name !== "web.history" || !ids.includes(p.thread_id)) return apply.call(this, method, args, options, cb);
      const thread = rows(ids.indexOf(p.thread_id));
      const end = Number(p.cursor ?? 96);
      const base = { thread, pending: [], queue: [], webOnly: true };
      if (p.history_basis?.revision) return result({ ...base, sync: { unchanged: true, revision: "f".repeat(64) } });
      const turns = Array.from({ length: 8 }, (_, index) => {
        const n = end - 8 + index;
        const table = Array.from({ length: 90 }, (_, k) => "| **Item " + k + "** | value " + n + " |").join("\n");
        return { id: "turn-" + n, status: "completed",
          items: [{ id: "user-" + n, type: "userMessage", content: [{ type: "text", text: "Prompt " + n }] },
            { id: "reply-" + n, type: "agentMessage", text: "| Key | Value |\n|---|---|\n" + table }] };
      });
      return result({ ...base, turns, nextCursor: end > 8 ? String(end - 8) : null,
        ...(!p.cursor && { sync: { revision: "f".repeat(64), order: turns.map(turn => ({ id: turn.id, digest: "a".repeat(64) })) } }) });
    };
  }, { ids: [f.thread, f.second, f.catchup], cwd: f.home });
  await page.getByLabel("채팅 검색").fill("Catalog");
  const list = page.getByLabel("채팅 목록", { exact: true });
  await expect(list.getByRole("link", { name: /Catalog 0\b/ })).toBeVisible();
  const next = page.getByRole("button", { name: "채팅 더 보기", exact: true });
  for (let i = 1; i <= 12; i++) {
    await next.click();
    await expect(list.locator('[data-chat-thread]').last()).toContainText("Catalog " + (50 * (i + 1) - 1));
  }
  const sidebarRows = await list.locator("[data-chat-thread]").count();
  await page.getByLabel("채팅 검색").fill("");
  await list.getByRole("link", { name: /Catalog 0\b/ }).click();
  const messages = page.getByLabel("대화 내용", { exact: true });
  await expect(messages.getByText("Prompt 95", { exact: true })).toBeAttached();
  const cdp = await context.newCDPSession(page);
  const browser = await context.browser()!.newBrowserCDPSession();
  async function usage() {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await cdp.send("HeapProfiler.collectGarbage");
    const heap = await cdp.send("Runtime.getHeapUsage");
    const processes = (await browser.send("SystemInfo.getProcessInfo")).processInfo.filter(p => p.type === "renderer");
    const rss = process.platform === "darwin" && processes.length ? execFileSync("/bin/ps",
      ["-o", "rss=", "-p", processes.map(p => p.id).join(",")], { encoding: "utf8" }).trim().split(/\s+/).map(Number) : [];
    return { rendererRssMiB: rss.length ? Math.round(Math.max(...rss) / 1024) : undefined, heapMiB: Math.round(heap.usedSize / 1048576 * 10) / 10, liveElements: await page.locator("*").count(),
      turnCount: await messages.locator(".turn").count(), ...await cdp.send("Memory.getDOMCounters") };
  }
  const initial = await usage();
  for (let n = 80; n >= 0; n -= 8) {
    await messages.getByRole("button", { name: "이전 메시지 불러오기", exact: true }).evaluate((el: HTMLButtonElement) => el.click());
    await expect(messages.getByText("Prompt " + n, { exact: true })).toBeAttached();
  }
  const oldest = await usage();
  const newer = messages.getByRole("button", { name: "더 최근 메시지", exact: true });
  if (await newer.count()) {
    await newer.click();
    await expect(messages.getByText("Prompt 8", { exact: true })).toBeAttached();
    await messages.getByRole("button", { name: "이전 메시지 불러오기", exact: true }).evaluate((el: HTMLButtonElement) => el.click());
    await expect(messages.getByText("Prompt 0", { exact: true })).toBeAttached();
  }
  const latest = messages.getByRole("button", { name: "최신 대화 보기", exact: true });
  if (await latest.count()) await latest.click();
  const switches = [];
  for (let i = 0; i < 60; i++) {
    const id = [f.second, f.catchup, f.thread][i % 3];
    await list.locator('[data-chat-thread="' + id + '"] a').click();
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", id);
    await expect(messages.getByText("Prompt 95", { exact: true })).toBeAttached();
    if ((i + 1) % 12 === 0) switches.push(await usage());
  }
  const revisited = switches[0];
  console.log("CODEXM_MEMORY", JSON.stringify({ sidebarRows, initial, oldest, revisited, switches }));
  expect(sidebarRows).toBeLessThanOrEqual(50);
  await expect.poll(() => page.evaluate(() => {
    const current = (window as any).Meteor.connection._subscriptions;
    return Object.values(current).filter((sub: any) => sub.name === "codexm.chatChanges" && sub.ready)
      .map((sub: any) => sub.params[0]);
  })).toEqual([f.thread]);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => page.evaluate(() => Object.values((window as any).Meteor.connection._subscriptions)
    .filter((sub: any) => sub.name === "codexm.chatChanges").length)).toBe(0);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => page.evaluate(() => Object.values((window as any).Meteor.connection._subscriptions)
    .filter((sub: any) => sub.name === "codexm.chatChanges" && sub.ready).length)).toBe(1);
  expect(oldest.turnCount).toBeLessThanOrEqual(32);
  expect(revisited.turnCount).toBeLessThanOrEqual(32);
  expect(oldest.liveElements).toBeLessThan(initial.liveElements * 2);
  for (const sample of switches) {
    expect(sample.heapMiB).toBeLessThan(initial.heapMiB + 24);
    expect(sample.liveElements).toBeLessThan(initial.liveElements * 2);
  }
  expect(switches.at(-1)!.heapMiB).toBeLessThan(revisited.heapMiB + 8);
});
