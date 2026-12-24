import { test, expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const url = process.env.CODEXM_WEB_TEST_URL;
const fixture = process.env.CODEXM_CHAT_GUI_FIXTURE;
const binary = process.env.CODEXM_CHAT_GUI_BINARY;
const credentials = process.env.CODEXM_WEB_MEMBER_FIXTURE;
test.skip(!url || !fixture || !binary || !credentials || process.env.CODEXM_WEB_TEST_MODE !== "members",
  "requires an isolated multi-user web fixture");

function call(page: Page, method: string, params: Record<string, unknown> = {}) {
  return page.evaluate(({ method, params }) => new Promise<{ code?: string; reason?: string; result?: any }>(resolve => {
    const direct = ["codexm.cachedHistory", "codexm.prefetchHistory", "codexm.applyChatDefaults", "codexm.applyIdleAccount"].includes(method);
    const request = direct ? [method === "codexm.applyIdleAccount" ? params.account : params] : [method, params, crypto.randomUUID()];
    (window as any).Meteor.apply(direct ? method : "codexm.call", request,
      { noRetry: true }, (error: any, result: any) => resolve({ code: error?.error, reason: error?.reason, result }));
  }), { method, params });
}

async function create(page: Page, prompt: string) {
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  await page.getByRole("textbox", { name: "메시지", exact: true }).fill(prompt);
  await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
  await expect(page.locator(".user-message").getByText(prompt, { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "작업을 확인했습니다" })).toBeVisible();
  return id;
}

test("a member cannot release other chats or apply an account to idle chats", async ({ page }) => {
  const data = JSON.parse(readFileSync(credentials!, "utf8")).member;
  const login = await page.request.post(url + "/auth/login", { headers: { Origin: url! }, data });
  expect(login.status()).toBe(200);
  await page.goto(url!);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "설정", exact: true });
  await expect(modal).toBeVisible();
  await expect(modal.getByRole("button", { name: /연결 관리|계정 관리/ })).toHaveCount(0);
  for (const method of ["web.guiQuitPreview", "web.codexmQuitPreview", "web.codexmQuit"]) {
    expect((await call(page, method, { web_principal: "owner" })).code).toBe("forbidden");
  }
  expect((await call(page, "web.accountExclusions")).code).toBe("unsupported");
  expect((await call(page, "codexm.applyIdleAccount", { account: "first-browser-login" })).code).toBe("forbidden");
});

test("separate logins can use only their own web chats, including cached data and files", async ({ browser }) => {
  test.setTimeout(90_000);
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const logins = JSON.parse(readFileSync(credentials!, "utf8"));
  const ownerContext = await browser.newContext();
  const memberContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();
  try {
    for (const [page, role] of [[owner, "primary"], [member, "member"]] as const) {
      const login = await page.request.post(url + "/auth/login", { headers: { Origin: url! }, data: logins[role] });
      expect(login.status()).toBe(200);
      await page.goto(url!);
      await expect(page.getByLabel("채팅 검색", { exact: true })).toBeVisible();
      const catalog = await call(page, "web.catalog");
      expect(catalog.code, `${role} catalog ${catalog.reason ?? ""}`).toBeUndefined();
      await expect(page.getByRole("button", { name: "새 채팅", exact: true })).toBeEnabled();
    }
    const chats = (page: Page) => page.getByLabel("채팅 목록", { exact: true });
    await expect(chats(owner).getByText("긴 이력 페이지 테스트", { exact: true })).toBeVisible();
    await expect(chats(member).getByText("표시할 채팅이 없습니다.")).toBeVisible();
    await expect(member.getByLabel("프로젝트 필터")).toHaveCount(0);

    const archive = await call(owner, "web.catalog", { archived: true });
    expect(archive.result?.threads.some((chat: { id: string }) => chat.id === data.archived)).toBe(true);
    expect((await call(member, "web.catalog", { archived: true })).result?.total).toBe(0);
    expect((await call(member, "web.thread", { thread_id: data.archived })).code).toBe("chat_not_found");

    // The first catalog ready call above has already frozen the legacy list.
    const additionsPath = join(fixture!, "new-catalog-chats.json");
    writeFileSync(join(fixture!, "create-new-catalog-chats"), "");
    await expect.poll(() => existsSync(additionsPath)).toBe(true);
    const { native, orphan } = JSON.parse(readFileSync(additionsPath, "utf8"));
    const recorded = JSON.parse(readFileSync(join(data.state, "ownership-v1", "legacy.json"), "utf8"));
    expect(recorded).not.toContain(native);
    expect(recorded).not.toContain(orphan);
    const opened = await call(owner, "web.thread", { thread_id: native });
    expect(opened.result?.id, opened.reason || opened.code).toBe(native);
    expect((await call(owner, "web.history", { thread_id: native })).result?.thread.id).toBe(native);
    expect((await call(owner, "web.thread", { thread_id: orphan })).code).toBe("chat_not_found");
    expect((await call(member, "web.thread", { thread_id: native })).code).toBe("chat_not_found");
    await owner.reload();
    await expect(chats(owner).getByText("최근 생성한 데스크톱 채팅", { exact: true })).toBeVisible();
    await expect(chats(member).getByText("최근 생성한 데스크톱 채팅", { exact: true })).toHaveCount(0);

    const ownerID = await create(owner, "OWNER_WEB_MEMBER_FIXTURE_MARKER");
    const memberID = await create(member, "MEMBER_WEB_FIXTURE_MARKER");
    const queued = "MEMBER_QUEUE_FIXTURE_MARKER";
    await member.getByRole("textbox", { name: "메시지", exact: true }).fill(queued);
    await member.getByRole("button", { name: "큐에 추가", exact: true }).click();
    await expect(member.locator(".user-message").getByText(queued, { exact: true })).toBeVisible();
    for (const [page, mine, theirs] of [[owner, ownerID, memberID], [member, memberID, ownerID]] as const) {
      const scoped = async () => (await call(page, "web.catalog")).result?.threads.map((chat: { id: string }) => chat.id);
      await expect.poll(scoped).toContain(mine);
      expect(await scoped()).not.toContain(theirs);
      expect((await call(page, "codexm.cachedHistory", { thread_id: theirs, preview: true })).code).toBe("chat_not_found");
      expect((await call(page, "web.history", { thread_id: mine })).result?.thread.id).toBe(mine);
      for (const method of ["web.thread", "web.history", "web.activity", "codexm.cachedHistory", "codexm.prefetchHistory", "web.items",
        "web.send", "web.resume", "web.fork", "web.archive", "web.rename", "web.queuePause", "web.queueResume", "web.artifacts"]) {
        expect((await call(page, method, { thread_id: theirs, web_principal: "owner" })).code, method).toBe("chat_not_found");
      }
      expect((await page.request.post(url + "/uploads/" + theirs, { headers: { Origin: url!,
        "Content-Type": "application/octet-stream", "X-CodexM-Filename": "fixture.txt" }, data: Buffer.from("fixture") })).status()).toBe(404);
      expect((await page.request.post(url + "/uploads/" + mine, { headers: { Origin: url!,
        "Content-Type": "application/octet-stream", "X-CodexM-Filename": "fixture.txt" }, data: Buffer.from("fixture") })).status()).toBe(201);
      await page.goto(url + "/chat/" + theirs);
      await expect(page.getByText(/채팅을 찾을 수 없습니다/).first()).toBeVisible();
      await page.goto(url + "/chat/" + mine);
      await expect(page.getByRole("heading", { name: "작업을 확인했습니다" }).first()).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "작업을 확인했습니다" }).first()).toBeVisible();
    }
    const original = await call(owner, "web.artifacts", { thread_id: data.thread });
    const originalFile = original.result?.find((file: { name: string }) => file.name === "fixture-comparison.html");
    expect(originalFile).toBeTruthy();
    const link = url + "/artifacts/" + data.thread + "/" + originalFile.id;
    expect((await owner.request.get(link)).status()).toBe(200);
    expect((await member.request.get(link)).status()).toBe(404);
    expect((await member.request.post(url + "/auth/terminal-ticket", { headers: { Origin: url! }, data: {} })).status()).toBe(403);
    expect((await member.request.post(url + "/auth/push", { headers: { Origin: url! }, data: {} })).status()).toBe(403);
    expect((await call(member, "web.directories")).code).toBe("forbidden");
    expect((await call(member, "accounts.remove", { name: "first-browser-login" })).code).toBe("forbidden");
    expect((await call(member, "web.guiQuitPreview")).code).toBe("forbidden");
    expect((await call(member, "web.usageReset", { credit_id: "fixture-credit" })).code).toBe("forbidden");
    expect((await call(member, "codexm.applyChatDefaults", { account: "first-browser-login" })).code).toBe("forbidden");
    expect((await call(owner, "codexm.applyChatDefaults", { fast: true })).code).toBeUndefined();
    for (const page of [owner, member]) {
      await expect(page.getByRole("button", { name: "Fast 모드", exact: true }))
        .toHaveAttribute("aria-pressed", page === owner ? "true" : "false");
      await page.getByRole("button", { name: "설정", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: "연결 관리", exact: true })).toHaveCount(page === owner ? 1 : 0);
      await dialog.getByRole("navigation").getByRole("button", { name: "전체 채팅", exact: true }).click();
      await expect(dialog.getByRole("combobox", { name: "계정", exact: true })).toHaveCount(page === owner ? 1 : 0);
      await expect(dialog.getByRole("combobox", { name: "Fast 모드", exact: true })).toHaveValue("");
    }
  } finally {
    await Promise.all([ownerContext.close(), memberContext.close()]);
  }
});

test("signing out lets the next login restore its own chat and keeps incoming chat links", async ({ page }) => {
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const logins = JSON.parse(readFileSync(credentials!, "utf8"));
  async function signIn(role: "primary" | "member") {
    await page.getByLabel("아이디", { exact: true }).fill(logins[role].username);
    await page.getByLabel("비밀번호", { exact: true }).fill(logins[role].password);
    await page.getByRole("button", { name: "로그인", exact: true }).click();
    await expect(page.getByLabel("채팅 검색", { exact: true })).toBeVisible();
  }
  async function signOut(section: "로그인" | "계정 관리") {
    await page.getByRole("button", { name: "설정", exact: true }).click();
    const settings = page.getByRole("dialog");
    await settings.getByRole("navigation", { name: "설정 메뉴" }).getByRole("button", { name: section }).click();
    await settings.getByRole("button", { name: "로그아웃" }).click();
    await expect(page.getByLabel("아이디", { exact: true })).toBeVisible();
    await expect(page).toHaveURL(url! + "/");
  }
  const chat = page.locator(".conversation");
  await page.goto(url!);
  await signIn("member");
  await expect(page.getByRole("button", { name: "새 채팅", exact: true })).toBeEnabled();
  const memberChat = await create(page, "MEMBER_RESTORE_AFTER_SIGNOUT");
  const hasSavedMemberChat = () => page.evaluate(thread => new Promise<boolean>(resolve => {
    const db = indexedDB.open("codexm-recent-history");
    db.onerror = () => resolve(false);
    db.onsuccess = () => {
      if (!db.result.objectStoreNames.contains("transcripts")) { db.result.close(); resolve(false); return; }
      const keys = db.result.transaction("transcripts").objectStore("transcripts").getAllKeys();
      keys.onsuccess = () => {
        resolve(keys.result.some(key => Array.isArray(key) && key[1] === thread));
        db.result.close();
      };
    };
  }), memberChat);
  await expect.poll(hasSavedMemberChat).toBe(true);
  await signOut("로그인");
  await expect.poll(hasSavedMemberChat).toBe(false);
  await page.goto(url + "/chat/" + data.thread);
  await signIn("primary");
  await expect(chat).toHaveAttribute("data-thread-id", data.thread);
  await signOut("계정 관리");
  await signIn("member");
  await expect(chat).toHaveAttribute("data-thread-id", memberChat);
  await signOut("로그인");
  await page.goto(url + "/chat/" + data.archived);
  await signIn("primary");
  await expect(chat).toHaveAttribute("data-thread-id", data.archived);
});

test("a terminal directory creates an empty chat in the open owner's web catalog", async ({ browser }) => {
  test.setTimeout(55_000);
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const logins = JSON.parse(readFileSync(credentials!, "utf8"));
  const owner = await browser.newPage();
  const member = await browser.newPage();
  try {
    for (const [page, role] of [[owner, "primary"], [member, "member"]] as const) {
      const login = await page.request.post(url + "/auth/login", { headers: { Origin: url! }, data: logins[role] });
      expect(login.status()).toBe(200);
      await page.goto(url!);
      await expect(page.getByLabel("채팅 목록", { exact: true })).toBeVisible();
    }
    const title = "터미널에서 만든 프로젝트";
    const cwd = join(data.home, title);
    mkdirSync(cwd);
    const output = execFileSync(binary!, ["--config", data.config, "app", "."], {
      cwd, env: { ...process.env, HOME: data.home }, encoding: "utf8", timeout: 35_000,
    });
    const address = output.trim().split("\n").at(-1)!;
    expect(address).toMatch(/\/chat\/[a-f0-9-]+$/);
    const id = new URL(address).pathname.split("/").at(-1)!;
    expect(address).toBe(url + "/chat/" + id);

    const entry = owner.getByLabel("채팅 목록", { exact: true }).getByRole("link", { name: title });
    await expect(entry).toBeVisible({ timeout: 16_000 });
    expect((await call(member, "web.catalog")).result?.threads.some((chat: { id: string }) => chat.id === id)).toBe(false);
    expect((await call(member, "web.thread", { thread_id: id })).code).toBe("chat_not_found");
    expect((await call(owner, "web.history", { thread_id: id })).result?.turns).toEqual([]);
    await entry.click();
    await expect(owner).toHaveURL(address);
    const chat = owner.locator(`.conversation[data-thread-id="${id}"]`);
    await expect(chat.locator(".chat-heading")).toContainText(realpathSync(cwd));
    await chat.getByRole("textbox", { name: "메시지", exact: true }).fill("TERMINAL_CHAT_FIRST_MESSAGE");
    await chat.getByRole("button", { name: "즉시 실행", exact: true }).click();
    await expect(chat.locator(".user-message").getByText("TERMINAL_CHAT_FIRST_MESSAGE", { exact: true })).toBeVisible();
    await expect(chat.getByRole("heading", { name: "작업을 확인했습니다" })).toBeVisible();
  } finally {
    await Promise.all([owner.close(), member.close()]);
  }
});

test("an assigned login opens one existing native chat and can work only there", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const { assigned, primary } = JSON.parse(readFileSync(credentials!, "utf8"));
  test.skip(!assigned);
  const page = await browser.newPage();
  const admin = await browser.newPage();
  try {
    await page.goto(url!);
    await page.getByLabel("아이디", { exact: true }).fill(assigned.username);
    await page.getByLabel("비밀번호", { exact: true }).fill(assigned.password);
    await page.getByRole("button", { name: "로그인", exact: true }).click();
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", data.catchup);
    const userId = await page.evaluate(() => (window as any).Meteor.userId());
    expect(userId).toMatch(/^[a-f0-9]{64}$/);
    expect((await call(page, "web.catalog")).result?.threads.map((t: { id: string }) => t.id)).toEqual([data.catchup]);
    expect((await call(page, "web.catalog", { archived: true })).result?.threads).toEqual([]);
    expect((await call(page, "web.catalog", { section: "chats" })).result.threads.map((t: { id: string }) => t.id)).toEqual([data.catchup]);
    const deniedWatch = await page.evaluate(thread => new Promise(resolve => {
      const sub = (window as any).Meteor.subscribe("codexm.chatChanges", thread, {
        onReady() { sub.stop(); resolve("ready"); },
        onStop(error: any) { resolve(error?.error); },
      });
    }), data.archived);
    expect(deniedWatch).toBe("chat_not_found");
    const settingsDenied = await page.evaluate(thread => new Promise(resolve => {
      const sub = (window as any).Meteor.subscribe("codexm.chatSettings", thread, {
        onReady() { sub.stop(); resolve("ready"); },
        onStop(error: any) { resolve(error?.error); },
      });
    }), data.archived);
    expect(settingsDenied).toBe("chat_not_found");
    for (const [thread, patch, code] of [
      [data.archived, { effort: "high" }, "chat_not_found"],
      [data.catchup, { account: "second-browser-login" }, "forbidden"],
    ] as const) {
      const denied = await page.evaluate(({ thread, patch }) => new Promise(resolve => (window as any).Meteor.apply(
        "codexm.saveChatSettings", [thread, patch], { noRetry: true }, (error: any) => resolve(error?.error))),
      { thread, patch });
      expect(denied).toBe(code);
    }
    const request_id = "assigned-receipt-verification";
    expect((await call(page, "web.sendStatus", { thread_id: data.catchup, request_id })).result?.status).toBe("unknown");
    expect((await call(page, "web.sendStatus", { thread_id: data.archived, request_id })).code).toBe("chat_not_found");
    expect(await page.getByRole("button", { name: "새 채팅", exact: true }).count()).toBe(0);
    for (const method of ["web.create", "web.fork", "web.archive", "web.rename", "web.usage"])
      expect((await call(page, method, { thread_id: data.catchup })).code, method).toBe("forbidden");
    for (const method of ["web.history", "web.thread", "web.items", "codexm.cachedHistory", "codexm.prefetchHistory"])
      expect((await call(page, method, { thread_id: data.archived })).code).toBe("chat_not_found");
    const signup = await page.evaluate(() => new Promise<boolean>(done => (window as any).Meteor.call("createUser",
      { username: "closed-fixture", password: "fixture-only-password" }, (err: any) => done(!!err))));
    expect(signup).toBe(true);
    expect((await page.request.post(url + "/auth/terminal-ticket", { headers: { Origin: url! }, data: { thread: data.catchup } })).status()).toBe(403);
    const task = "ASSIGNED_WORKSPACE_FIXTURE";
    await page.getByRole("textbox", { name: "메시지", exact: true }).fill(task);
    await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
    await expect(page.locator(".user-message").getByText(task, { exact: true })).toBeVisible();
    const finished = page.locator("article.turn").filter({ hasText: task });
    const author = `(${assigned.username}계정)`;
    await expect(finished.locator(".member-question").getByText(author, { exact: true })).toBeVisible();
    await expect(finished.locator(".assistant-message .member-author").last()).toHaveText(author);
    await expect(finished.locator(".member-question")).toHaveCSS("--member-color", "#f3a45f");
    await expect(page.getByRole("button", { name: `${assigned.username} 말풍선 색상 변경` })).toHaveCount(0);
    const deniedColor = await page.evaluate(({ thread, member }) => new Promise(resolve =>
      (window as any).Meteor.call("codexm.setMemberColor", thread, member, "#557799",
        (error: any) => resolve(error?.error))), { thread: data.catchup, member: userId });
    expect(deniedColor).toBe("forbidden");

    const adminLogin = await admin.request.post(url + "/auth/login", { headers: { Origin: url! }, data: primary });
    expect(adminLogin.status()).toBe(200);
    await admin.goto(url + "/chat/" + data.catchup);
    const adminTurn = admin.locator("article.turn").filter({ hasText: task });
    const adminQuestion = adminTurn.locator(".member-question");
    await expect(adminQuestion.getByText(author, { exact: true })).toBeVisible();
    await expect(adminTurn.locator(".assistant-message .member-author").last()).toHaveText(author);
    await adminQuestion.getByRole("button", { name: `${assigned.username} 말풍선 색상 변경` }).click();
    await adminQuestion.getByLabel(`${assigned.username} 말풍선 색상`, { exact: true }).fill("#557799");
    await adminQuestion.getByRole("button", { name: "저장", exact: true }).click();
    await expect(adminQuestion).toHaveCSS("--member-color", "#557799");
    await expect(finished.locator(".member-question")).toHaveCSS("--member-color", "#557799");
    await expect(finished.locator(".assistant-message.member-message").last()).toHaveCSS("--member-color", "#557799");
    const mdButton = finished.getByRole("button", { name: "답변 Markdown 다운로드" });
    await expect(mdButton).toBeVisible();
    const md = page.waitForEvent("download");
    await mdButton.click();
    const markdown = await md;
    expect(markdown.suggestedFilename()).toMatch(/\.md$/);
    const markdownPath = testInfo.outputPath("answer.md");
    await markdown.saveAs(markdownPath);
    expect(readFileSync(markdownPath, "utf8").trim()).toBeTruthy();
    expect(readFileSync(markdownPath, "utf8")).not.toContain(task);
    const deniedPDF = await page.request.post(url + "/auth/answer-pdf", {
      headers: { Origin: url! }, data: { thread: data.archived, text: "Not in this assignment" },
    });
    expect(deniedPDF.status()).toBe(404);
    if (process.env.CODEXM_WEB_TEST_PDF === "1") {
      const pdf = page.waitForEvent("download");
      await finished.getByRole("button", { name: "답변 PDF 다운로드" }).click();
      const downloaded = await pdf;
      expect(downloaded.suggestedFilename()).toMatch(/\.pdf$/);
      const pdfPath = testInfo.outputPath("answer.pdf");
      await downloaded.saveAs(pdfPath);
      expect(readFileSync(pdfPath).subarray(0, 5).toString()).toBe("%PDF-");
    }
    await page.reload();
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", data.catchup);
    await expect(page.locator(".user-message").getByText(task, { exact: true })).toBeVisible();
    await expect(finished.locator(".member-question")).toHaveCSS("--member-color", "#557799");
    // Both roles use the same synthetic Codex login but separate permission
    // profiles. An operator must get its own writer back before accepting work.
    const adminTask = "GUI_FIXTURE_ACTIVE_ASSIGNED_ADMIN_RETURN";
    await admin.getByRole("textbox", { name: "메시지", exact: true }).fill(adminTask);
    await admin.getByRole("button", { name: "즉시 실행", exact: true }).click();
    await expect(admin.locator(".user-message").getByText(adminTask, { exact: true })).toBeVisible();
    await expect(admin.getByRole("button", { name: "현재 턴 중지" })).toBeVisible();
    const rejected = await call(page, "web.send", { thread_id: data.catchup, text: "MUST_NOT_STEER_ADMIN", mode: "immediate" });
    expect(rejected.code).toBe("request_failed");
    expect(rejected.reason).toContain("현재 작업");
    const queued = "ASSIGNED_MEMBER_COLOR_QUEUE";
    await page.getByRole("textbox", { name: "메시지", exact: true }).fill(queued);
    await page.getByRole("button", { name: "큐에 추가", exact: true }).click();
    await expect.poll(async () => (await call(page, "web.history", { thread_id: data.catchup })).result?.queue?.length).toBe(1);
    await expect(admin.getByRole("button", { name: "현재 턴 중지" })).toBeVisible();
    writeFileSync(join(fixture!, "release-model"), "release isolated operator turn");
    const queuedTurn = admin.locator("article.turn").filter({ hasText: queued });
    await expect(queuedTurn.locator(".member-question").getByText(author, { exact: true })).toBeVisible();
    await expect(queuedTurn.locator(".assistant-message .member-author").last()).toHaveText(author);
    await expect(queuedTurn.locator(".member-question")).toHaveCSS("--member-color", "#557799");
    await expect(admin.locator(".user-message").getByText(queued, { exact: true })).toHaveCount(1);
    await expect(admin.locator(".user-message").getByText("MUST_NOT_STEER_ADMIN")).toHaveCount(0);
  } finally { await Promise.all([page.close(), admin.close()]); }
});

test("the external tools grant enables the skill picker for just the assigned chat", async ({ page }) => {
  test.setTimeout(90_000);
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const { assigned } = JSON.parse(readFileSync(credentials!, "utf8"));
  test.skip(!assigned);
  const account = "first-browser-login";
  const policy = (value: "on" | "off") => execFileSync(binary!, [
    "--config", data.config, "web", "user", "--member", "--username", assigned.username,
    "--codex-account", account, "--external-tools", value,
  ], { env: { ...process.env, HOME: data.home }, timeout: 15_000 });
  const login = async () => {
    const response = await page.request.post(url + "/auth/login", { headers: { Origin: url! }, data: assigned });
    expect(response.status()).toBe(200);
    await page.goto(url + "/chat/" + data.catchup);
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", data.catchup);
  };
  await login();
  const id = await page.evaluate(() => (window as any).Meteor.userId());
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  const params = { thread_id: data.catchup, external_tools: true };
  expect((await call(page, "web.skills", params)).code).toBe("forbidden");
  const home = join(data.state, "member-tools", account + "-" + id);
  mkdirSync(join(home, "skills", "member-proof"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.toml"), readFileSync(join(data.state, "member-runtime", account, "config.toml")), { mode: 0o600 });
  writeFileSync(join(home, "skills", "member-proof", "SKILL.md"),
    "---\nname: member-proof\ndescription: Local proof skill.\n---\n\nMEMBER_PROOF\n", { mode: 0o600 });
  await page.goto("about:blank");
  policy("on");
  try {
    await login();
    expect((await call(page, "web.skills", { thread_id: data.archived })).code).toBe("chat_not_found");
    expect((await call(page, "web.create")).code).toBe("forbidden");
    const input = page.getByRole("textbox", { name: "메시지", exact: true });
    await input.fill("$member-proof");
    await page.getByRole("option", { name: /member-proof/ }).click();
    await expect(page.getByRole("button", { name: "member-proof 스킬 제거" })).toBeVisible();
    await input.fill("TOOL_MEMBER_FIXTURE");
    await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
    const turn = page.locator("article.turn").filter({ hasText: "TOOL_MEMBER_FIXTURE" });
    await expect(turn.locator(".assistant-message").last()).toBeVisible();
    await page.goto("about:blank");
  } finally {
    policy("off");
  }
  await login();
  expect((await call(page, "web.skills", params)).code).toBe("forbidden");
});

test("assigned conversation export and search enforce the authenticated scope", async ({ page }) => {
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const { assigned } = JSON.parse(readFileSync(credentials!, "utf8"));
  test.skip(!assigned);
  const markdown = (thread: string) => page.request.post(url + "/auth/chat-markdown", {
    headers: { Origin: url! }, data: { thread, web_principal: "admin" },
  });
  expect((await markdown(data.catchup)).status()).toBe(401);
  expect((await page.request.post(url + "/auth/login", { headers: { Origin: url! }, data: assigned })).status()).toBe(200);
  await page.goto(url!);
  await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", data.catchup);
  const own = await markdown(data.catchup);
  expect(own.status()).toBe(200);
  expect(await own.text()).toContain("브라우저가 열리기 전 이력");
  expect((await markdown(data.thread)).status()).toBe(404);
  const search = await page.evaluate(() => new Promise(resolve => {
    const sub = (window as any).Meteor.subscribe("codexm.recentSearch", crypto.randomUUID(), "질문", "", "chats", {
      onReady() { sub.stop(); resolve("ready"); },
      onStop(error: any) { resolve(error?.error); },
    });
  }));
  expect(search).toBe("invalid_input");
});
