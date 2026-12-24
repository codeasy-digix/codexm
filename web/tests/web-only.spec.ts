import { devices, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatModel } from "../imports/contracts/web";
import { chatShortcutStorageKey } from "../imports/ui/chat-shortcuts";

const fixture = process.env.CODEXM_CHAT_GUI_FIXTURE;
const binary = process.env.CODEXM_CHAT_GUI_BINARY;
const url = process.env.CODEXM_WEB_TEST_URL;
test.skip(!fixture || !binary || !url || process.env.CODEXM_WEB_TEST_MODE !== "web-only",
  "requires the isolated web-only app and official runtime");

let browserCookies: Awaited<ReturnType<BrowserContext["cookies"]>>;

test.beforeAll(async ({ browser }) => {
  // Reuse a real fixture session for tests unrelated to authentication so
  // the login rate limiter does not depend on how quickly the suite runs.
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const context = await browser.newContext();
  try {
    execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
      stdio: "pipe", env: { ...process.env, HOME: config.home },
    });
    const response = await context.request.post(url! + "/auth/exchange", { headers: { Origin: url! },
      data: { token: readFileSync(join(config.state, "access"), "utf8").trim() } });
    expect(response.status()).toBe(200);
    browserCookies = await context.cookies(url);
  } finally { await context.close(); }
});

async function openFixture(page: Page, address = url!) {
  await page.context().addCookies(browserCookies);
  await page.goto(address);
}

test("connection settings confirm CodexM quit and keep the paused queue and web app available", async ({ page }) => {
  test.setTimeout(100_000);
  await openFixture(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("새 채팅").click();
  await button("채팅 만들기").click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const address = page.url();
  const input = page.getByRole("textbox", { name: "메시지", exact: true });
  await input.fill("GUI_FIXTURE_ACTIVE_BROWSER_QUIT");
  await button("즉시 실행").click();
  await expect(button("현재 턴 중지")).toBeEnabled();
  await input.fill("WEB_QUIT_KEEP_QUEUED");
  await button("큐에 추가").click();
  await expect(page.locator(".queue-entry")).toContainText("WEB_QUIT_KEEP_QUEUED");
  await expect(page.locator(".sidebar .brand").getByRole("button", { name: /종료/ })).toHaveCount(0);
  await button("설정").click();
  await button("연결 관리").click();
  await expect(button("GUI 종료")).toHaveCount(process.platform === "darwin" ? 1 : 0);
  await button("CodexM 종료").click();
  const dialog = page.getByRole("dialog", { name: "CodexM 전체 연결 해제" });
  await expect(dialog).toContainText("진행 중인 작업 1개");
  await expect(button("취소")).toBeFocused();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "설정", exact: true }).getByRole("button", { name: "닫기" }).click();
  await expect(button("현재 턴 중지")).toBeEnabled();
  await button("설정").click();
  await button("연결 관리").click();
  await button("CodexM 종료").click();
  await button("CodexM 전체 연결 해제").click();
  await expect(page.getByRole("status").filter({ hasText: "채팅 연결 1개를 해제했습니다" })).toBeVisible();
  await expect(page).toHaveURL(address);
  await expect(page.locator(".queue-pause-status")).toBeVisible();
  await page.locator(".queue-preview > summary").click();
  await expect(button("전체 대기열 재개")).toBeEnabled();
  await expect(page.locator(".queue-entry")).toContainText("WEB_QUIT_KEEP_QUEUED");
  await page.setViewportSize({ width: 375, height: 667 });
  await button("메뉴 열기").click();
  await button("설정").click();
  await button("연결 관리").click();
  const panel = page.locator(".settings-connections");
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await button("CodexM 종료").click();
  await expect(dialog).toContainText("해제할 CodexM 연결이 없습니다");
  await expect(button("CodexM 전체 연결 해제")).toBeDisabled();
});

test("the mobile copy button puts the full Markdown export on the clipboard", async ({ browser }, testInfo) => {
  const { thread } = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const context = await browser.newContext(devices["iPhone 15"]);
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url! });
    const page = await context.newPage();
    await openFixture(page, url + "/chat/" + thread);
    const turn = page.locator("article.turn").filter({ has: page.getByText("페이지 이력 26", { exact: true }) });
    const recordedTime = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
    for (const message of [turn.locator(".user-message"), turn.locator(".assistant-message.markdown").last()]) {
      await expect(message.locator("time")).toHaveAttribute("datetime", recordedTime);
      await expect(message.locator("time")).toHaveText(/^\d{4}\. \d{2}\. \d{2}\. \d{2}:\d{2}$/);
    }
    const markdownFile = page.waitForEvent("download");
    await turn.getByRole("button", { name: "답변 Markdown 다운로드", exact: true }).tap();
    const markdownPath = testInfo.outputPath("clipboard-comparison.md");
    await (await markdownFile).saveAs(markdownPath);
    const expected = readFileSync(markdownPath, "utf8");
    expect(expected).toContain("| 항목 | 표시 위치 |");
    expect(expected).toContain("```rust");

    const copy = turn.getByRole("button", { name: "답변 Markdown 복사", exact: true });
    await copy.tap();
    await expect(copy).toHaveText("복사 완료");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);

    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new DOMException("Denied by the browser", "NotAllowedError"); };
    });
    await copy.tap();
    await expect(turn.getByRole("alert")).toHaveText("클립보드에 복사하지 못했습니다.");
    await expect(copy).toHaveText("MD 복사");
  } finally {
    await context.close();
  }
});

test("a lost send acknowledgement recovers the draft from its receipt without resending", async ({ page }) => {
  test.setTimeout(100_000);
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("이 머신의 작업 폴더").fill(config.home);
  await dialog.getByLabel("채팅을 시작할 계정").selectOption("first-browser-login");
  await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const input = page.getByLabel("메시지", { exact: true });
  const direct = page.getByRole("button", { name: "즉시 실행", exact: true });
  await page.evaluate(() => {
    const meteor = (window as any).Meteor, apply = meteor.apply;
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method !== "codexm.call" || args[0] !== "web.send") return apply.call(this, method, args, options, callback);
      return apply.call(this, method, args, options, (error: unknown, result: any) => {
        if (error) callback(error);
        else sessionStorage.setItem("fixtureSendAck", result.status);
      });
    };
  });
  await input.fill("WEB_WRITER_RECEIPT_BROWSER");
  await direct.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("fixtureSendAck")), { timeout: 40_000 }).toBe("accepted");
  await expect(page.getByText("이전 입력이 접수된 것을 확인했습니다.", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(input).toHaveValue("");
  await expect(input).toBeEditable();
  await expect(page.locator(".user-message").getByText("WEB_WRITER_RECEIPT_BROWSER", { exact: true })).toHaveCount(1);

  await page.evaluate(() => {
    const meteor = (window as any).Meteor, apply = meteor.apply;
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method === "codexm.call" && args[0] === "web.send") {
        queueMicrotask(() => callback(Object.assign(new Error("cannot verify writer: context deadline exceeded"), { error: "input_not_sent" })));
        return;
      }
      return apply.call(this, method, args, options, callback);
    };
  });
  await input.fill("WEB_WRITER_DRAFT_RETAINED");
  await direct.click();
  await expect(page.getByRole("alert").filter({ hasText: "cannot verify writer" })).toBeVisible();
  await expect(input).toHaveValue("WEB_WRITER_DRAFT_RETAINED");
  await expect(input).toBeEditable();
  await expect(page.getByRole("button", { name: "초안 전송 잠금 해제" })).toHaveCount(0);
});

test("a send lost before admission restores the draft and rejects late delivery of that request", async ({ page }) => {
  const { catchup } = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page, url + "/chat/" + catchup);
  const input = page.getByLabel("메시지", { exact: true });
  const direct = page.getByRole("button", { name: "즉시 실행", exact: true });
  await expect(input).toBeEditable();
  await page.evaluate(() => {
    const app = window as any, meteor = app.Meteor, apply = meteor.apply;
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method !== "codexm.call" || args[0] !== "web.send" || app.deliverDelayedFixtureSend)
        return apply.call(this, method, args, options, callback);
      app.deliverDelayedFixtureSend = () => new Promise(resolve => apply.call(this, method, args, options,
        (error: any) => resolve(error?.error ?? "delivered")));
      queueMicrotask(() => callback(Object.assign(new Error("DDP disconnected before delivery"), { error: "invocation-failed" })));
    };
  });
  const marker = "WEB_SEND_LOST_BEFORE_ADMISSION";
  await input.fill(marker);
  await direct.click();
  await expect(page.getByText("이전 입력이 전송되지 않아 초안을 복구했습니다. 그대로 다시 보낼 수 있습니다.", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(input).toHaveValue(marker);
  await expect(input).toBeEditable();
  await expect(direct).toBeEnabled();
  expect(await page.evaluate(() => (window as any).deliverDelayedFixtureSend())).toBe("input_not_sent");
  const accepted = page.locator(".user-message").getByText(marker, { exact: true });
  await expect(accepted).toHaveCount(0);
  await direct.click();
  await expect(accepted).toHaveCount(1);
  await expect(input).toHaveValue("");
});

test("a late accepted receipt keeps edits made while the browser checks the previous send", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page, url + "/chat/" + config.catchup);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("이 머신의 작업 폴더").fill(config.home);
  await dialog.getByLabel("채팅을 시작할 계정").selectOption("first-browser-login");
  await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const input = page.getByLabel("메시지", { exact: true });
  const direct = page.getByRole("button", { name: "즉시 실행", exact: true });
  await page.evaluate(() => {
    const app = window as any, meteor = app.Meteor, apply = meteor.apply;
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method === "codexm.call" && args[0] === "web.send")
        return apply.call(this, method, args, options, (error: unknown) =>
          callback(error ?? Object.assign(new Error("DDP reply lost"), { error: "invocation-failed" })));
      if (method === "codexm.call" && args[0] === "web.sendStatus")
        return apply.call(this, method, args, options, (error: unknown, result: unknown) => {
          app.deliverFixtureReceipt = () => callback(error, result);
        });
      return apply.call(this, method, args, options, callback);
    };
  });
  const accepted = "WEB_SEND_ACCEPTED_BEFORE_REPLY_LOSS";
  const next = "WEB_NEXT_DRAFT_WHILE_CHECKING";
  await input.fill(accepted);
  await direct.click();
  await page.waitForFunction(() => typeof (window as any).deliverFixtureReceipt === "function");
  await expect(input).toBeEditable();
  await expect(direct).toBeDisabled();
  await input.fill(next);
  await page.evaluate(() => (window as any).deliverFixtureReceipt());
  await expect(page.getByText("이전 입력이 접수된 것을 확인했습니다.", { exact: true })).toBeVisible();
  await expect(input).toHaveValue(next);
  await expect(direct).toBeEnabled();
  await expect(page.locator(".user-message").getByText(accepted, { exact: true })).toHaveCount(1);
  await expect(page.locator(".user-message").getByText(next, { exact: true })).toHaveCount(0);
});

test("question exports preserve Markdown while the reply streams", async ({ page, context }, testInfo) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url! });
  await openFixture(page);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("이 머신의 작업 폴더").fill(config.home);
  await dialog.getByLabel("채팅을 시작할 계정").selectOption("first-browser-login");
  await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);

  const marker = "GUI_FIXTURE_ACTIVE_BROWSER WEB_MARKDOWN_VIEW_FIXTURE";
  const literal = "```html\n&#x20;\n```\n`&#x20;` &lt;tag&gt;";
  await page.getByLabel("메시지", { exact: true }).fill(`${marker}\n첫째 줄&#x20;\n둘째 줄&#32;\n\n${literal}`);
  await page.getByRole("button", { name: "즉시 실행", exact: true }).click();

  const expected = `${marker}\n첫째 줄 \n둘째 줄 \n\n${literal}`;
  const prompt = page.locator(".user-message p").filter({ hasText: marker });
  await expect.poll(() => prompt.textContent()).toBe(expected);
  const live = page.locator(".live-message");
  await expect(live.getByRole("heading", { name: "스트리밍 제목" })).toBeVisible();
  await expect(live.locator("strong")).toHaveText("강조된 문장");
  await expect(live.getByRole("table").getByRole("cell", { name: "예시 값" })).toBeVisible();
  await expect(live.locator("pre code")).toHaveText("코드 표기");

  const question = page.locator(".user-message").filter({ hasText: marker });
  const markdownFile = page.waitForEvent("download");
  await question.getByRole("button", { name: "질문 Markdown 다운로드", exact: true }).click();
  const markdown = await markdownFile;
  const mdPath = testInfo.outputPath("question.md");
  expect(markdown.suggestedFilename()).toMatch(/-질문-.*\.md$/);
  await markdown.saveAs(mdPath);
  expect(readFileSync(mdPath, "utf8")).toBe(expected);
  const copy = question.getByRole("button", { name: "질문 Markdown 복사", exact: true });
  await copy.click();
  await expect(copy).toHaveText("복사 완료");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);

  if (process.env.CODEXM_WEB_TEST_PDF === "1") {
    const [pdf, request] = await Promise.all([
      page.waitForEvent("download"),
      page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === "/auth/answer-pdf"),
      question.getByRole("button", { name: "질문 PDF 다운로드", exact: true }).click(),
    ]);
    expect(request.postDataJSON()).toEqual({ thread: new URL(page.url()).pathname.split("/").at(-1), text: expected });
    expect(pdf.suggestedFilename()).toMatch(/-질문-.*\.pdf$/);
    const pdfPath = testInfo.outputPath("question.pdf");
    await pdf.saveAs(pdfPath);
    expect(readFileSync(pdfPath).subarray(0, 5).toString()).toBe("%PDF-");
  }
  const stop = page.getByRole("button", { name: "현재 턴 중지" });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(stop).toHaveCount(0);
});

test("iPhone Return selects an open command and otherwise inserts a line break", async ({ browser }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const context = await browser.newContext(devices["iPhone 15"]);
  try {
    const page = await context.newPage();
    await openFixture(page);
    await page.getByRole("button", { name: "메뉴 열기", exact: true }).click();
    await page.getByRole("button", { name: "새 채팅", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("이 머신의 작업 폴더").fill(config.home);
    await dialog.getByLabel("채팅을 시작할 계정").selectOption("first-browser-login");
    await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
    await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);

    const editor = page.getByLabel("메시지", { exact: true });
    const run = page.getByRole("button", { name: "즉시 실행", exact: true });
    await expect(editor).toHaveAttribute("enterkeyhint", "enter");
    const goal = page.getByRole("button", { name: "목표 지정 제거", exact: true });
    await editor.fill("이 요청의 /goal");
    await expect(page.getByRole("listbox", { name: "명령과 스킬" }).getByRole("option", { name: /^\/goal/ })).toBeVisible();
    await editor.press("Enter");
    await expect(goal).toBeVisible();
    await expect(editor).toHaveValue("이 요청의 ");
    await expect(dialog).toHaveCount(0);
    await goal.tap();

    await editor.fill("/goal");
    await editor.press("Shift+Enter");
    await expect(editor).toHaveValue("/goal\n");
    await expect(goal).toHaveCount(0);

    await editor.fill("아이폰 첫째 줄");
    await editor.press("Enter");
    await expect(editor).toHaveValue("아이폰 첫째 줄\n");
    await page.keyboard.insertText("둘째 줄");
    const prompt = page.locator(".user-message p").filter({ hasText: "아이폰 첫째 줄" });
    await expect(prompt).toHaveCount(0);
    await expect(run).not.toHaveAttribute("aria-keyshortcuts", "Enter");
    await run.click();
    await expect.poll(() => prompt.textContent()).toBe("아이폰 첫째 줄\n둘째 줄");
  } finally {
    await context.close();
  }
});

test("iPhone can tap goal over the transcript even if the keyboard loses focus", async ({ browser }) => {
  const { thread } = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const context = await browser.newContext(devices["iPhone 15"]);
  try {
    const page = await context.newPage();
    await openFixture(page, url + "/chat/" + thread);
    const editor = page.getByLabel("메시지", { exact: true });
    const menu = page.getByRole("listbox", { name: "명령과 스킬" });
    const option = menu.getByRole("option", { name: /^\/goal/ });
    const chip = page.getByRole("button", { name: "목표 지정 제거", exact: true });
    await expect(page.locator(".message-scroll .user-message").first()).toBeVisible();
    await editor.fill("/");
    await expect(option).toBeVisible();
    await option.evaluate(button => {
      button.addEventListener("pointerup", () => {
        document.querySelector<HTMLTextAreaElement>(".composer textarea")?.blur();
      }, { once: true });
    });
    const optionRect = (await option.boundingBox())!;
    const transcript = (await page.locator(".message-scroll").boundingBox())!;
    const x = optionRect.x + optionRect.width / 2;
    const y = optionRect.y + optionRect.height / 2;
    expect(y).toBeGreaterThan(transcript.y);
    expect(y).toBeLessThan(transcript.y + transcript.height);
    await page.touchscreen.tap(x, y);
    await expect(chip).toBeVisible();
    await expect(menu).toBeHidden();
    await expect(editor).toBeFocused();

    await chip.tap();
    await editor.fill("/goal");
    await expect(option).toBeVisible();
    await editor.evaluate((field: HTMLTextAreaElement) => {
      field.setRangeText("\n", field.selectionStart, field.selectionEnd, "end");
      field.dispatchEvent(new InputEvent("input", { inputType: "insertLineBreak", bubbles: true }));
    });
    await expect(chip).toBeVisible();
    await expect(editor).toHaveValue("");
  } finally {
    await context.close();
  }
});

async function clickNotification(page: Page, path: string) {
  const delivered = await page.evaluate(path => new Promise<boolean>(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = (accepted: boolean) => { clearTimeout(timeout); port1.close(); port2.close(); resolve(accepted); };
    const timeout = window.setTimeout(() => finish(false), 2500);
    port1.onmessage = event => finish(event.data === true);
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
      origin: location.origin, data: { type: "codexm:notification", path }, ports: [port2],
    }));
  }), path);
  expect(delivered).toBe(true);
}

test("the browser checks its saved session while the socket is still connecting", async ({ context, page }) => {
  async function holdConnection(target: Page) {
    const pending: Array<() => void> = [];
    let released = false;
    await target.routeWebSocket(address => address.pathname.endsWith("/websocket"), socket => {
      const server = socket.connectToServer();
      socket.onMessage(frame => {
        if (released) server.send(frame);
        else pending.push(() => server.send(frame));
      });
    });
    return { held: () => pending.length > 0,
      release() { released = true; pending.splice(0).forEach(send => send()); } };
  }

  const returningSocket = await holdConnection(page);
  let savedTicketReads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/auth/ticket") savedTicketReads++; });
  const savedTicket = page.waitForResponse("**/auth/ticket");
  await openFixture(page);
  await expect.poll(returningSocket.held).toBe(true);
  expect((await savedTicket).status()).toBe(200);
  await expect(page.getByText("로그인 상태를 확인하고 있습니다…", { exact: true })).toBeVisible();
  await expect(page.getByLabel("채팅 검색")).toHaveCount(0);
  await expect(page.getByLabel("로컬 접속 코드", { exact: true })).toHaveCount(0);
  returningSocket.release();
  await expect(page.getByLabel("채팅 검색")).toBeVisible();
  expect(savedTicketReads).toBe(1);

  await page.close();
  await context.clearCookies();
  const first = await context.newPage();
  const firstSocket = await holdConnection(first);
  let extraModeReads = 0;
  first.on("request", request => { if (new URL(request.url()).pathname === "/auth/mode") extraModeReads++; });
  const noCookie = first.waitForResponse("**/auth/ticket");
  await first.goto(url!);
  await expect.poll(firstSocket.held).toBe(true);
  expect((await noCookie).status()).toBe(401);
  const code = first.getByLabel("로컬 접속 코드", { exact: true });
  await expect(code).toBeVisible();

  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: config.home },
  });
  await code.fill(readFileSync(join(config.state, "access"), "utf8").trim());
  const newTicket = first.waitForResponse(response => new URL(response.url()).pathname === "/auth/ticket" && response.status() === 200);
  await first.getByRole("button", { name: "연결", exact: true }).click();
  await newTicket;
  await expect(code).toHaveCount(0);
  await expect(first.getByLabel("채팅 검색")).toHaveCount(0);
  firstSocket.release();
  await expect(first.getByLabel("채팅 검색")).toBeVisible();
  expect(extraModeReads).toBe(0);
});

test("returning to the site restores the last chat and links and notifications take priority", async ({ context, page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: config.home },
  });
  const home = url! + "/";
  const first = "/chat/" + config.thread;
  const other = "/chat/" + config.second;
  const missing = "/chat/00000000-0000-4000-8000-000000000000";
  const lastChatKey = "codexm.lastChat.owner";
  await page.goto(home);
  await page.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
  await page.getByRole("button", { name: "연결", exact: true }).click();
  await page.getByRole("link", { name: /긴 이력 페이지 테스트/ }).click();
  await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.thread);
  await page.close();

  const reopened = await context.newPage();
  const transcript = reopened.locator(".conversation");
  await reopened.goto(home);
  await expect(reopened).toHaveURL(url! + first);
  await expect(transcript).toHaveAttribute("data-thread-id", config.thread);

  await reopened.goto(url! + other);
  await expect(transcript).toHaveAttribute("data-thread-id", config.second);
  await reopened.getByRole("link", { name: /긴 이력 페이지 테스트/ }).click();
  await expect(transcript).toHaveAttribute("data-thread-id", config.thread);
  await clickNotification(reopened, other);
  await expect(reopened).toHaveURL(url! + other);
  await expect(transcript).toHaveAttribute("data-thread-id", config.second);
  await reopened.goto(home);
  await expect(reopened).toHaveURL(url! + other);
  await expect(transcript).toHaveAttribute("data-thread-id", config.second);

  await reopened.goto(home + "?push=1");
  await expect(reopened.getByRole("button", { name: /새 채팅 시작/ })).toBeVisible();
  await expect(reopened).toHaveURL(home + "?push=1");
  expect(await reopened.evaluate(key => localStorage.getItem(key), lastChatKey)).toBe(other);

  await reopened.goto(url! + missing);
  await expect(reopened.getByText("이 주소의 채팅을 찾을 수 없습니다.")).toBeVisible();
  expect(await reopened.evaluate(key => localStorage.getItem(key), lastChatKey)).toBe(other);
  await reopened.evaluate(({ key, path }) => localStorage.setItem(key, path), { key: lastChatKey, path: missing });
  await reopened.goto(home);
  await expect(reopened.getByRole("button", { name: /새 채팅 시작/ })).toBeVisible();
  await expect(reopened).toHaveURL(home);
  expect(await reopened.evaluate(key => localStorage.getItem(key), lastChatKey)).toBeNull();
});

test("a notification received at startup takes priority over the last chat", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const other = "/chat/" + config.second;
  await page.addInitScript(({ previous, next }) => {
    localStorage.setItem("codexm.lastChat.owner", previous);
    const worker = navigator.serviceWorker;
    const browserStart = worker.startMessages.bind(worker);
    worker.startMessages = () => {
      browserStart();
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = event => {
        document.documentElement.dataset.pushAccepted = String(event.data);
        port1.close();
      };
      worker.dispatchEvent(new MessageEvent("message", {
        origin: location.origin, data: { type: "codexm:notification", path: next }, ports: [port2],
      }));
    };
  }, { previous: "/chat/" + config.thread, next: other });
  await openFixture(page);
  await expect(page.locator("html")).toHaveAttribute("data-push-accepted", "true");
  await expect(page).toHaveURL(url! + other);
  await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.second);
});

test("Mongo history and each header field can finish independently on a cold switch", async ({ context, page }) => {
  test.skip(process.env.CODEXM_WEB_TEST_MONGO !== "1", "requires the isolated MongoDB fixture");
  const { thread } = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page);
  await expect(page.getByLabel("채팅 검색", { exact: true })).toBeVisible();
  await page.evaluate(id => new Promise<void>((resolve, reject) =>
    (window as any).Meteor.apply("codexm.call", ["web.history", { thread_id: id }, ""], { noRetry: true },
      (error: unknown) => error ? reject(error) : resolve())), thread);
  const fresh = await context.newPage();
  const held = new Map<string, () => void>();
  const waits = new Set(["codexm.chatSettings", "web.history", "web.activity", "web.models", "web.usage"]);
  let preview = false;
  await fresh.routeWebSocket(target => target.pathname.endsWith("/websocket"), socket => {
    const server = socket.connectToServer();
    socket.onMessage(message => {
      const frame = JSON.parse(String(message));
      const calls = Array.isArray(frame) ? frame.map(value => JSON.parse(value)) : [frame];
      const nameOf = (item: any) => item.method === "codexm.call" ? item.params[0] : item.method || item.name;
      preview ||= calls.some(item => item.method === "codexm.cachedHistory" && item.params[0]?.preview);
      const name = calls.map(nameOf).find(key => waits.has(key));
      if (name) held.set(name, () => { waits.delete(name); server.send(message); });
      else server.send(message);
    });
  });
  try {
    await fresh.goto(url + "/chat/" + thread);
    await expect(fresh.getByText("페이지 이력 26", { exact: true })).toBeVisible();
    expect(preview).toBe(true);
    const account = fresh.getByLabel("이번에 사용할 계정", { exact: true });
    await expect(account).toBeDisabled();
    await expect(account).toHaveAttribute("aria-busy", "true");
    expect(held.has("web.history")).toBe(false);
    held.get("codexm.chatSettings")!();
    await expect(account).toBeEnabled();
    const model = fresh.getByLabel("모델", { exact: true });
    await expect(model).toHaveAttribute("aria-busy", "true");
    await expect(fresh.locator(".account-limits .part-spinner").first()).toBeVisible();
    await expect(fresh.locator(".activity-footer .part-spinner")).toBeVisible();
    await expect.poll(() => held.size).toBe(5);
    held.get("web.models")!();
    await expect(model).toBeEnabled();
    await expect(fresh.locator(".history-syncing")).toBeVisible();
    held.get("web.usage")!();
    held.get("web.activity")!();
    held.get("web.history")!();
    await expect(fresh.locator(".history-syncing")).toHaveCount(0);
    await expect(fresh.getByText("페이지 이력 26", { exact: true })).toHaveCount(1);
  } finally { await fresh.close(); }
});

test("reopening a browser tab restores locally saved older turns before its history response", async ({ context, page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const address = url! + "/chat/" + config.thread;
  await openFixture(page, address);
  await expect(page.getByText("페이지 이력 26", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "이전 메시지 불러오기", exact: true }).click();
  await expect(page.getByText("페이지 이력 17", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(thread => new Promise<number>(resolve => {
    const db = indexedDB.open("codexm-recent-history");
    db.onerror = () => resolve(0);
    db.onsuccess = () => {
      if (!db.result.objectStoreNames.contains("transcripts")) { db.result.close(); resolve(0); return; }
      const rows = db.result.transaction("transcripts").objectStore("transcripts").getAll();
      rows.onsuccess = () => {
        resolve(rows.result.find(row => row.thread === thread && row.page.sync?.order?.length)?.page.turns.length ?? 0);
        db.result.close();
      };
    };
  }), config.thread)).toBeGreaterThan(8);
  await page.close();

  const reopened = await context.newPage();
  let release: (() => void) | undefined;
  let knownTurns = 0, serverCacheReads = 0;
  await reopened.routeWebSocket(target => target.pathname.endsWith("/websocket"), socket => {
    const server = socket.connectToServer();
    socket.onMessage(message => {
      const frame = JSON.parse(String(message));
      const calls = Array.isArray(frame) ? frame.map(value => JSON.parse(value)) : [frame];
      if (calls.some(item => item.method === "codexm.cachedHistory" && item.params?.[0]?.thread_id === config.thread)) serverCacheReads++;
      const history = calls.find(item => item.method === "codexm.call" && item.params?.[0] === "web.history" &&
        item.params[1]?.thread_id === config.thread && !item.params[1].cursor);
      if (!release && history) {
        knownTurns = history.params[1].history_basis?.turns?.length ?? 0;
        release = () => server.send(message);
      } else server.send(message);
    });
  });
  await reopened.goto(address);
  await expect(reopened.getByText("페이지 이력 17", { exact: true })).toBeVisible();
  await expect(reopened.getByText("페이지 이력 26", { exact: true })).toBeVisible();
  await expect.poll(() => knownTurns).toBeGreaterThan(0);
  expect(serverCacheReads).toBe(0);
  await expect(reopened.getByText("최근 대화를 불러오는 중…")).toHaveCount(0);
  release!();
  await reopened.close();
});

test("mobile notifications reveal the latest reply and retry an unresolved chat", async ({ browser }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    const first = "/chat/" + config.thread;
    const other = "/chat/" + config.second;
    await openFixture(page, url! + first);
    const account = page.getByLabel("이번에 사용할 계정", { exact: true });
    await account.selectOption("second-browser-login");
    const messages = page.getByLabel("대화 내용");
    const gap = () => messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    const readEarlier = async () => {
      await expect.poll(() => messages.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(500);
      await messages.evaluate(node => new Promise<void>(resolve => {
        node.addEventListener("scroll", () => resolve(), { once: true });
        node.scrollTop = Math.floor((node.scrollHeight - node.clientHeight) / 2);
      }));
      await expect.poll(gap).toBeGreaterThan(200);
    };
    await readEarlier();
    await page.getByRole("button", { name: "메뉴 열기", exact: true }).click();
    const length = await page.evaluate(() => history.length);
    await clickNotification(page, first);
    await expect(page.locator(".menu-toggle")).toHaveAttribute("aria-expanded", "false");
    await expect(account).toHaveValue("second-browser-login");
    expect(await page.evaluate(() => history.length)).toBe(length);
    await expect.poll(gap).toBeLessThan(3);

    await readEarlier();
    await page.evaluate(id => {
      const meteor = (window as any).Meteor, apply = meteor.apply;
      meteor.apply = function (name: string, args: any[], options: unknown, callback: (error: Error) => void) {
        if (name === "codexm.call" && args[0] === "web.thread" && args[1]?.thread_id === id) {
          meteor.apply = apply;
          callback(new Error("temporary fixture lookup failure"));
          return;
        }
        return apply.call(this, name, args, options, callback);
      };
    }, config.second);
    await clickNotification(page, other);
    await expect(page.getByText("채팅을 불러오지 못했습니다.", { exact: true })).toBeVisible();
    await clickNotification(page, other);
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.second);
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    await page.goBack();
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.thread);
    await expect.poll(gap).toBeGreaterThan(200);
    await page.goForward();
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.second);
    await clickNotification(page, first);
    await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.thread);
    await expect.poll(gap).toBeLessThan(3);
  } finally {
    await context.close();
  }
});

test("mobile rotation preserves the visible message and the jump button returns to the latest", async ({ browser }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const portrait = { width: 390, height: 844 };
  const landscape = { width: 844, height: 390 };
  const context = await browser.newContext({ viewport: portrait, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    await openFixture(page, url! + "/chat/" + config.thread);
    const messages = page.getByLabel("대화 내용");
    const jump = page.getByRole("button", { name: "맨 아래로", exact: true });
    const gap = () => messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    await expect(page.getByText("페이지 이력 26", { exact: true })).toBeVisible();
    await expect.poll(gap).toBeLessThan(3);
    await expect(jump).toHaveCount(0);

    // The latest reply should stay in view even when rotation shrinks the pane.
    await page.setViewportSize(landscape);
    await expect.poll(gap).toBeLessThan(3);
    await page.setViewportSize(portrait);
    await expect.poll(gap).toBeLessThan(3);

    await messages.evaluate(node => { node.scrollTop = 0; });
    await expect(page.getByText("페이지 이력 17", { exact: true })).toBeVisible();
    await expect.poll(() => messages.evaluate(node => node.scrollTop)).toBeGreaterThan(200);

    const marker = page.getByText("페이지 이력 22", { exact: true });
    await marker.evaluate(text => new Promise<void>(resolve => {
      const item = text.closest(".user-message")!;
      const node = item.closest<HTMLDivElement>(".message-scroll")!;
      node.addEventListener("scroll", () => requestAnimationFrame(() => resolve()), { once: true });
      node.scrollTop += item.getBoundingClientRect().top - node.getBoundingClientRect().top - 22;
    }));
    await expect(jump).toBeVisible();
    const offset = () => marker.evaluate(text => {
      const item = text.closest(".user-message")!;
      return item.getBoundingClientRect().top - item.closest(".message-scroll")!.getBoundingClientRect().top;
    });
    const displacement = async () => Math.abs(await offset() - 22);
    await expect.poll(displacement).toBeLessThan(2);
    await page.setViewportSize(landscape);
    await expect.poll(displacement).toBeLessThan(2);
    await expect(jump).toBeVisible();
    await page.setViewportSize(portrait);
    await expect.poll(displacement).toBeLessThan(2);

    const button = (await jump.boundingBox())!;
    const pane = (await messages.boundingBox())!;
    expect(button.y).toBeGreaterThan(pane.y);
    expect(button.y + button.height).toBeLessThanOrEqual(pane.y + pane.height);
    await jump.tap();
    await expect.poll(gap).toBeLessThan(3);
    await expect(jump).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("mobile header pickers show inline defaults, wrap long shortcuts, and preserve Fast", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    await openFixture(page);
    await page.getByRole("button", { name: "메뉴 열기", exact: true }).click();
    await page.getByRole("button", { name: "새 채팅", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "채팅 만들기", exact: true }).click();
    await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
    const account = page.getByRole("combobox", { name: "이번에 사용할 계정", exact: true });
    const model = page.getByRole("combobox", { name: "모델", exact: true });
    const effort = page.getByRole("combobox", { name: "Reasoning effort", exact: true });
    const fast = page.getByRole("button", { name: "Fast 모드", exact: true });
    await expect(model).toBeEnabled();
    const available = await page.evaluate(() => new Promise<ChatModel[]>((resolve, reject) =>
      (window as any).Meteor.apply("codexm.call", ["web.models", { account: "default" }, ""], { noRetry: true },
        (error: Error | null, models: ChatModel[]) => error ? reject(error) : resolve(models))));
    const fastModel = available.find(item => item.fast && item.efforts.includes("high"));
    expect(fastModel).toBeDefined();
    await page.evaluate(({ key, model }) => localStorage.setItem(key, JSON.stringify({
      "Alt+Shift+KeyM": { kind: "model", value: model },
      "Control+Alt+Shift+PageDown": { kind: "model", value: model },
      "Control+Alt+Shift+Backspace": { kind: "model", value: model },
      "Meta+Control+Alt+Shift+End": { kind: "model", value: model },
      "Alt+Shift+KeyE": { kind: "effort", value: "high" },
    })), { key: chatShortcutStorageKey, model: fastModel!.model });
    await page.reload();
    await expect(model).toBeEnabled();
    for (const picker of [account, model, effort]) {
      await expect(picker.locator(".turn-option-default")).toHaveText("Default");
      await expect(picker.locator('option[value=""]')).toHaveCount(0);
    }
    // A reload can re-enable the picker while the model list is refreshing.
    await expect.poll(() => model.locator("option").evaluateAll(options => options.map(item => (item as HTMLOptionElement).value)))
      .toEqual(available.map(item => item.model));
    await page.keyboard.press("Alt+Shift+KeyM");
    await expect(model).toHaveValue(fastModel!.model);
    await expect(effort).toBeEnabled();
    await page.keyboard.press("Alt+Shift+KeyE");
    await expect(effort).toHaveValue("high");
    const modelName = fastModel!.displayName || fastModel!.model;
    for (const [picker, text, shortcut] of [[model, modelName, "Alt+⇧+M"], [effort, "High", "Alt+⇧+E"]] as const) {
      await expect(picker.locator("option:checked .turn-option-main > span")).toHaveText(text);
      await expect(picker.locator("option:checked .turn-option-shortcut")).toContainText(shortcut);
      const closed = picker.locator("+ .turn-picker-value");
      await expect(closed).toBeVisible();
      await expect(closed).toHaveText(text);
      await expect(closed).toHaveCSS("pointer-events", "none");
    }
    await expect(fast).toBeEnabled();
    await expect(fast).toHaveAttribute("aria-pressed", "false");
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      const [modelBox, fastBox, effortBox] = await Promise.all([model.boundingBox(), fast.boundingBox(), effort.boundingBox()]);
      expect(modelBox!.y).toBeCloseTo(fastBox!.y, 0);
      expect(effortBox!.y).toBeCloseTo(fastBox!.y, 0);
      expect(modelBox!.x + modelBox!.width).toBeLessThanOrEqual(fastBox!.x);
      expect(effortBox!.x + effortBox!.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 320, height: 700 });
    await model.click();
    await expect(model).toHaveCSS("appearance", "base-select");
    await expect(model.locator("option:checked .turn-option-shortcut")).toBeVisible();
    const [optionName, longHint, badge] = await Promise.all([
      model.locator("option:checked .turn-option-main > span").boundingBox(),
      model.locator("option:checked .turn-option-shortcut").boundingBox(),
      model.locator(".turn-option-default").boundingBox(),
    ]);
    expect(longHint!.y).toBeGreaterThanOrEqual(optionName!.y + optionName!.height);
    expect(await model.locator("option:checked .turn-option-shortcut").evaluate(hint =>
      hint.scrollWidth <= hint.clientWidth)).toBe(true);
    expect(badge!.x + badge!.width).toBeLessThanOrEqual(320);
    await model.press("Escape");
    await expect(model.locator(":scope:open")).toHaveCount(0);
    await expect(model).toHaveValue(fastModel!.model);
    await page.evaluate(() => {
      const app = window as any;
      const apply = app.Meteor.apply;
      const tiers: string[] = app.sentTiers = [];
      app.Meteor.apply = function (...args: any[]) {
        if (args[0] === "codexm.call" && args[1][0] === "web.send") tiers.push(args[1][1].service_tier);
        return apply.apply(this, args);
      };
    });
    const input = page.getByRole("textbox", { name: "메시지", exact: true });
    await fast.click();
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    await input.fill("FAST_BROWSER_REQUEST");
    await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
    await expect(page.locator(".user-message").getByText("FAST_BROWSER_REQUEST", { exact: true })).toBeVisible();
    await fast.click();
    await expect(fast).toHaveAttribute("aria-pressed", "false");
    await input.fill("STANDARD_BROWSER_QUEUE");
    await page.getByRole("button", { name: "큐에 추가", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).sentTiers)).toEqual(["fast", "default"]);
  } finally {
    await context.close();
  }
});

test("returning to an existing tab makes its chat the next one restored", async ({ context, page }) => {
  // Playwright gives every page emulated focus by default. Use Chromium's actual foreground tab.
  await (await context.newCDPSession(page)).send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await page.bringToFront();
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: config.home },
  });
  const home = url! + "/";
  const first = url! + "/chat/" + config.thread;
  await page.goto(first);
  await page.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
  await page.getByRole("button", { name: "연결", exact: true }).click();
  await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.thread);

  const second = await context.newPage();
  await (await context.newCDPSession(second)).send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await second.bringToFront();
  await second.goto(url! + "/chat/" + config.second);
  await expect(second.locator(".conversation")).toHaveAttribute("data-thread-id", config.second);
  const remembered = () => page.evaluate(() => localStorage.getItem("codexm.lastChat.owner"));
  await expect.poll(remembered).toBe("/chat/" + config.second);
  await page.bringToFront();
  await expect.poll(remembered).toBe("/chat/" + config.thread);
  await second.reload();
  await expect(second.locator(".conversation")).toHaveAttribute("data-thread-id", config.second);
  expect(await remembered()).toBe("/chat/" + config.thread);
  await page.goto(home);
  await expect(page).toHaveURL(first);
  await expect(page.locator(".conversation")).toHaveAttribute("data-thread-id", config.thread);
});

test("a visible chat warms its latest turns and opens them before the first foreground history response", async ({ page }) => {
  test.setTimeout(90_000);
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: config.home },
  });
  await page.goto(url!);
  await expect(page.getByLabel("로컬 접속 코드", { exact: true })).toBeVisible();
  await page.evaluate(thread => {
    const instrument = window as any;
    const meteor = instrument.Meteor, apply = meteor.apply;
    const pages: string[] = instrument.prefetchedPages = [];
    const pending: Array<() => void> = [];
    instrument.foreground = [];
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method === "codexm.prefetchHistory" && args[0]?.thread_id === thread)
        return apply.call(this, method, args, options, (error: any, history: any) => {
          if (!error && history?.turns?.length) pages.push(JSON.stringify(history.turns));
          callback(error, history);
        });
      if (method === "codexm.cachedHistory" && args[0]?.thread_id === thread)
        instrument.foreground.push(method);
      if (method === "codexm.call" && args[0] === "web.history" && args[1]?.thread_id === thread) {
        instrument.foreground.push("web.history");
        pending.push(() => apply.call(this, method, args, options, callback));
        return;
      }
      return apply.call(this, method, args, options, callback);
    };
    instrument.releaseHistory = () => {
      meteor.apply = apply;
      for (const send of pending) send();
    };
  }, config.catchup);
  await page.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
  await page.getByRole("button", { name: "연결", exact: true }).click();
  const row = page.getByRole("link", { name: /오프라인 갱신 테스트/ });
  await expect(row).toBeVisible();
  const prefetched = () => page.evaluate(() => (window as any).prefetchedPages.join("\n"));
  await expect.poll(prefetched, { timeout: 25_000 }).toContain("브라우저가 열리기 전 이력");

  writeFileSync(join(fixture!, "append-offline-history"), "", { mode: 0o600 });
  await expect.poll(() => existsSync(join(fixture!, "appended-offline-history"))).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve, reject) =>
    (window as any).Meteor.apply("codexm.refreshCatalog", [], { noRetry: true }, (error: Error | null) => error ? reject(error) : resolve())));
  const latest = "웹을 닫은 동안 추가된 이력 18";
  await expect.poll(prefetched, { timeout: 30_000 }).toContain(latest);
  await expect(page).toHaveURL(url! + "/");
  expect(await page.evaluate(() => (window as any).foreground)).toEqual([]);

  await row.click();
  await expect(page.getByText(latest, { exact: true })).toBeVisible({ timeout: 3000 });
  await expect(page.getByText("최근 대화를 불러오는 중…")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).foreground)).toEqual(["web.history"]);
  await page.evaluate(() => (window as any).releaseHistory());
});

test("mobile swipes open and close the sidebar without changing the current chat", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    const touch = await context.newCDPSession(page);
    await openFixture(page);
    const menu = page.locator(".menu-toggle");
    const sidebar = page.getByRole("complementary", { name: "탐색" });
    const transcript = page.getByLabel("대화 내용");
    const centerY = async () => {
      const bounds = (await transcript.boundingBox())!;
      return Math.round(bounds.y + bounds.height / 2);
    };
    async function swipe(x: number, startY: number, dx: number, dy: number) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: startY }] });
      for (let step = 1; step <= 12; step++) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [
          { x: x + dx * step / 12, y: startY + dy * step / 12 },
        ] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(await page.locator("html").evaluate(element => getComputedStyle(element).overscrollBehaviorX)).toBe("none");
    // Use the area just inside the OS gesture region on phones that reserve it.
    await swipe(32, await centerY(), 205, 0);
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await sidebar.getByRole("link", { name: /긴 이력 페이지 테스트/ }).click();
    await expect(page.getByRole("heading", { name: "긴 이력 페이지 테스트", exact: true })).toBeVisible();
    await expect(transcript.locator(".turn").first()).toBeAttached();
    const address = page.url();
    const historyLength = await page.evaluate(() => history.length);
    const y = await centerY();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await swipe(4, y, 205, 4);
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(sidebar.getByLabel("채팅 검색")).toBeVisible();
    await swipe(4, y, 205, 0);
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(page).toHaveURL(address);
    await swipe(245, y, -150, 2);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.click();
    const list = sidebar.getByLabel("채팅 목록", { exact: true });
    expect(await list.evaluate(node => getComputedStyle(node).touchAction)).toContain("pan-y");
    // Chrome's compositor may mark an entire gesture over the nested scroller
    // non-cancelable. Exercise that event sequence as well as real CDP input.
    await list.getByRole("link").first().evaluate(target => {
      const at = (x: number) => new Touch({ identifier: 1, target, clientX: x, clientY: 320 });
      for (const [type, x] of [["touchstart", 220], ["touchmove", 160], ["touchend", 80]] as const) {
        const touch = at(x);
        target.dispatchEvent(new TouchEvent(type, {
          bubbles: true, cancelable: false, touches: type === "touchend" ? [] : [touch], changedTouches: [touch],
        }));
      }
    });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await swipe(4, y, 175, 0);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await swipe(88, y, 210, 0);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await transcript.evaluate(node => { node.scrollTop = 0; });
    await swipe(32, y, 3, -140);
    await expect.poll(() => transcript.evaluate(node => node.scrollTop)).toBeGreaterThan(40);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(page).toHaveURL(address);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
    await page.goBack();
    await expect(page).toHaveURL(url! + "/");
  } finally {
    await context.close();
  }
});

test("installed web push recovers an existing enrollment and handles proxy errors and expiration", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: config.home },
  });
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const device = { endpoint: "https://web.push.apple.com/synthetic-direct-push",
    keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  await page.addInitScript(device => {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    Object.defineProperty(Notification, "permission", { get: () => "denied", configurable: true });
    const enrollment = "codexm-test-native-push";
    const record = {
      endpoint: device.endpoint, toJSON: () => device,
      unsubscribe: async () => { sessionStorage.removeItem(enrollment); return true; },
    };
    let attempts = 0;
    Object.defineProperty(window, "pushManager", {
      configurable: true,
      value: {
        getSubscription: async () => sessionStorage.getItem(enrollment) ? record : null,
        subscribe: async (options: PushSubscriptionOptionsInit) => {
          if (!navigator.userActivation.isActive || !options.userVisibleOnly) throw new Error("missing click");
          if (++attempts === 1 && !sessionStorage.getItem(enrollment)) throw new DOMException("device rejected request", "NotAllowedError");
          sessionStorage.setItem(enrollment, "yes");
          return record;
        },
      },
    });
    PushManager.prototype.subscribe = async () => { throw new Error("service worker used"); };
  }, device);
  let registrations = 0, recoveries = 0, deliveries = 0, routed = false;
  await page.route("**/auth/push", async route => {
    const { action, routedClicks } = route.request().postDataJSON() ?? {};
    if (action === "subscribe" && ++registrations === 1) {
      return route.fulfill({ status: 503, json: { error: "일시적인 등록 실패" } });
    }
    if (action === "restore") { recoveries++; routed ||= routedClicks === true; }
    if (action === "test") {
      if (++deliveries === 1) return route.fulfill({ status: 502, contentType: "text/html", body: "" });
      return route.fulfill({ status: 410, json: { error: "기기의 푸시 구독이 만료됐습니다." } });
    }
    return route.continue();
  });
  await page.goto(url!);
  await page.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
  await page.getByRole("button", { name: "연결", exact: true }).click();
  async function settings() {
    await page.getByRole("button", { name: "설정", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "설정", exact: true });
    await dialog.getByRole("button", { name: "알림", exact: true }).click();
    return dialog;
  }
  const dialog = await settings();
  const enable = dialog.getByRole("button", { name: "이 기기에서 알림 켜기" });
  await enable.click();
  await expect(dialog.getByRole("alert")).toContainText("NotAllowedError");
  expect(registrations).toBe(0);
  await enable.click();
  await expect(dialog.getByRole("alert")).toHaveText("CodexM 서버 등록 실패 · 일시적인 등록 실패");
  await enable.click();
  await expect(dialog.getByRole("status")).toHaveText("이 기기에서 완료 알림을 받습니다.");
  expect(registrations).toBe(2);
  await dialog.getByRole("button", { name: "테스트 알림" }).click();
  await expect(dialog.getByRole("alert")).toContainText("테스트 알림 전송을 확인하지 못했습니다 (HTTP 502)");
  await expect(dialog.getByRole("button", { name: "알림 끄기" })).toBeEnabled();
  expect(deliveries).toBe(1);

  await page.reload();
  await expect.poll(() => recoveries).toBeGreaterThan(0);
  await expect.poll(() => routed).toBe(true);
  const reopened = await settings();
  await reopened.getByRole("button", { name: "테스트 알림" }).click();
  await expect(reopened.getByRole("alert")).toContainText("푸시 구독이 만료됐습니다.");
  await expect(reopened.getByRole("button", { name: "이 기기에서 알림 켜기" })).toBeEnabled();
  expect(registrations).toBe(2);
  expect(deliveries).toBe(2);
});

test("work details show commands, diffs, and tool results while loading long output on demand", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
    stdio: "pipe", env: { ...process.env, HOME: config.home },
  });
  await page.goto(url!);
  await page.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
  await page.getByRole("button", { name: "연결", exact: true }).click();
  const fixtureChat = page.getByRole("link", { name: /긴 명령 출력 검증/ });
  await expect(fixtureChat).toBeVisible();
  await page.evaluate(() => {
    const meteor = (window as any).Meteor;
    const apply = meteor.apply;
    const calls: string[] = (window as any).__workCalls = [];
    const items = [
      { id: "fixture-file", type: "fileChange", status: "completed", changes: [
        { path: "src/settings.ts", kind: { type: "update" }, diff: "-old value\n+new value" },
      ] },
      { id: "fixture-mcp", type: "mcpToolCall", server: "fixture", tool: "read_file", status: "completed",
        arguments: { path: "FIXTURE_RAW_ARGUMENT" }, result: { content: [{ type: "text", text: "Read <em>literal text</em>" }] } },
      { id: "fixture-dynamic", type: "dynamicToolCall", tool: "check_result", status: "completed",
        contentItems: [{ type: "inputText", text: "Dynamic result" }] },
    ];
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method === "codexm.call") {
        calls.push(args[0]);
        if (args[0] === "web.items") {
          return apply.call(this, method, args, options, (error: any, result: any) => callback(error, error ? result : {
            ...result, data: [...result.data, ...items.map(item => ({ item }))],
          }));
        }
      }
      return apply.call(this, method, args, options, callback);
    };
  });
  const called = (method: string) => page.evaluate(name => (window as any).__workCalls.filter((call: string) => call === name).length, method);
  await fixtureChat.click();
  await expect(page.locator(".turn")).toHaveCount(1);
  expect(await called("web.items")).toBe(0);
  const detail = page.locator(".turn-details");
  const answer = page.locator(".turn-details ~ .markdown");
  await expect(answer.getByRole("heading", { name: "작업을 확인했습니다" })).toBeVisible();
  await detail.locator(":scope > summary").click();
  await expect(answer.getByRole("heading", { name: "작업을 확인했습니다" })).toBeVisible();
  const command = detail.locator(".tool-item").filter({ hasText: "printf" });
  await expect(command).toHaveCount(1);
  expect(await called("web.item")).toBe(0);
  await command.locator(":scope > summary").click();
  await expect(command.getByLabel("실행 명령")).toContainText("printf");
  await expect.poll(async () => (await command.getByLabel("실행 출력").textContent())?.length || 0).toBeGreaterThan(40000);
  await expect(command.getByText("종료 코드 0", { exact: true })).toBeVisible();
  expect(await called("web.item")).toBe(1);

  const changes = detail.locator(".tool-item").filter({ hasText: "파일 변경" });
  await changes.locator(":scope > summary").click();
  await expect(changes.getByLabel("파일 변경 내용")).toBeHidden();
  await changes.getByText("src/settings.ts", { exact: true }).click();
  await expect(changes.getByLabel("파일 변경 내용")).toContainText("+new value");

  const mcp = detail.locator(".tool-item").filter({ hasText: "fixture · read_file" });
  await mcp.locator(":scope > summary").click();
  await expect(mcp.getByLabel("도구 출력")).toHaveText("Read <em>literal text</em>");
  await expect(mcp.getByLabel("도구 출력").locator("em")).toHaveCount(0);
  await expect(mcp.getByText("FIXTURE_RAW_ARGUMENT", { exact: false })).toHaveCount(0);
  await mcp.getByText("원본 JSON", { exact: true }).click();
  await expect(mcp.getByText("FIXTURE_RAW_ARGUMENT", { exact: false })).toBeVisible();

  const dynamic = detail.locator(".tool-item").filter({ hasText: "check_result" });
  await dynamic.locator(":scope > summary").click();
  await expect(dynamic.getByLabel("도구 출력")).toHaveText("Dynamic result");
  await detail.locator(":scope > summary").click();
  await expect(detail.locator(".tool-item")).toHaveCount(0);
  await detail.locator(":scope > summary").click();
  await command.locator(":scope > summary").click();
  await expect(command.getByLabel("실행 출력")).toBeVisible();
  expect(await called("web.item")).toBe(2);
});

test("the composer keeps uploaded files across reload and submits them to the official runtime", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("이 머신의 작업 폴더").fill(config.home);
  await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEioAAAAASUVORK5CYII=", "base64");
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "파일 첨부", exact: true }).click();
  await (await choosing).setFiles([
    { name: "uploaded memo.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic browser attachment") },
    { name: "uploaded image.png", mimeType: "image/png", buffer: image },
  ]);
  const attachments = page.getByRole("list", { name: "첨부한 파일" });
  await expect(attachments.getByText("uploaded image.png")).toBeVisible();
  await page.reload();
  await expect(attachments.getByText("uploaded memo.txt")).toBeVisible();
  await expect(attachments.getByText("uploaded image.png")).toBeVisible();
  await page.locator(".composer textarea").fill("BROWSER_UPLOAD_CHECK");
  await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
  await expect(attachments).toHaveCount(0);
  const submitted = page.locator(".user-message").filter({ hasText: "BROWSER_UPLOAD_CHECK" });
  await expect(submitted).toContainText("uploaded memo.txt");
  const preview = submitted.locator("img");
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
});

test("immediate instructions appear below the in-progress reply and keep their order on reload", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const input = page.getByRole("textbox", { name: "메시지", exact: true });
  const run = page.getByRole("button", { name: "즉시 실행", exact: true });
  const stop = page.getByRole("button", { name: "현재 턴 중지", exact: true });
  const initial = "GUI_FIXTURE_ACTIVE_BROWSER_GOAL_INPUT";
  await input.fill(initial);
  await run.click();
  await expect(stop).toBeEnabled();
  const reply = "완료 전에도 보이는 답변";
  const turn = page.locator(".turn").last();
  const messages = turn.locator(".user-message p, .live-message > p");
  await expect(messages).toHaveText([initial, reply]);
  const followUp = "응답이 작성되는 중에 보낸 추가 지시";
  await input.fill(followUp);
  await run.click();
  await expect(messages).toHaveText([initial, reply, followUp]);
  const goal = "/goal 같은 채팅에서 목표를 등록하는 시험";
  await input.fill(goal);
  await run.click();
  const message = page.locator(".user-message").getByText(goal, { exact: true });
  await expect(message).toHaveCount(1);
  await expect(messages).toHaveText([initial, reply, followUp, goal]);
  const times = turn.locator(".user-message time");
  await expect(times).toHaveCount(3);
  const recorded = await times.evaluateAll(nodes => nodes.map(node => node.getAttribute("datetime")));
  expect(recorded.every(value => value && Number.isFinite(Date.parse(value)))).toBe(true);
  expect(Date.parse(recorded[0]!)).toBeLessThanOrEqual(Date.parse(recorded[1]!));
  await expect(turn.locator(".live-message time")).toHaveText(/^\d\d:\d\d$/);
  await expect(stop).toBeEnabled();
  await page.reload();
  await expect(message).toHaveCount(1);
  await expect(messages).toHaveText([initial, reply, followUp, goal]);
  await expect.poll(() => times.evaluateAll(nodes => nodes.map(node => node.getAttribute("datetime")))).toEqual(recorded);
  await expect(stop).toBeEnabled();
  await stop.click();
  await expect(stop).toHaveCount(0);
});

test("stopping a chat with no waiting input leaves the queue empty and the run button resumes the same chat", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const address = page.url();
  const stop = page.getByRole("button", { name: "현재 턴 중지", exact: true });
  const run = page.getByRole("button", { name: "즉시 실행", exact: true });
  const input = page.getByRole("textbox", { name: "메시지", exact: true });
  await input.fill("GUI_FIXTURE_ACTIVE_STOP_WITHOUT_QUEUE");
  await run.click();
  await expect(stop).toBeEnabled();
  await stop.click();
  await expect(run).toHaveAttribute("title", "중단한 작업 이어가기");
  await expect(page.getByRole("button", { name: "전체 대기열 재개", exact: true })).toHaveCount(0);
  await expect(page.locator(".queue-entry")).toHaveCount(0);

  await expect(input).toHaveValue("");
  await run.click();
  await expect(stop).toBeEnabled();
  const continued = page.locator(".user-message").getByText("continue", { exact: true });
  await expect(continued).toHaveCount(1);
  await stop.click();
  await expect(run).toHaveAttribute("title", "중단한 작업 이어가기");
  await input.fill("continue");
  await run.click();
  await expect(continued).toHaveCount(2);
  await expect(page).toHaveURL(address);
  await expect(page.locator(".queue-entry")).toHaveCount(0);
  await stop.click();
  await expect(run).toHaveAttribute("title", "중단한 작업 이어가기");
  await input.fill("새 입력은 중지한 빈 대기열의 상태를 물려받지 않습니다");
  await page.getByRole("button", { name: "큐에 추가", exact: true }).click();
  await expect(page.locator(".user-message").getByText("새 입력은 중지한 빈 대기열의 상태를 물려받지 않습니다", { exact: true })).toBeVisible();
  await expect(page.locator(".queue-pause-status")).toHaveCount(0);
  await expect(page).toHaveURL(address);
});

test("an account change only takes effect when a chat input is submitted", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  let holdMode: "immediate" | "queue" | undefined;
  let release: (() => void) | undefined;
  await page.routeWebSocket(target => target.pathname.endsWith("/websocket"), socket => {
    const server = socket.connectToServer();
    socket.onMessage(message => {
      const frame = JSON.parse(String(message));
      const requests = Array.isArray(frame) ? frame.map(item => JSON.parse(item)) : [frame];
      if (holdMode && requests.some(request => request.method === "codexm.call" &&
        request.params?.[0] === "web.send" && request.params[1].mode === holdMode)) {
        holdMode = undefined;
        release = () => server.send(message);
      } else {
        server.send(message);
      }
    });
  });
  const cli = (args: string[]) => execFileSync(binary!, ["--config", config.config, "web", ...args], {
    stdio: "pipe", env: { ...process.env, HOME: config.home }, encoding: "utf8",
  });
  const status = JSON.parse(cli(["status"]));
  expect(status).toMatchObject({ running: true, os_service: true, external_supervisor: true, web_only: true });
  cli(["--no-open"]);
  await page.goto(url!);
  await page.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
  await page.getByRole("button", { name: "연결", exact: true }).click();
  const account = page.getByRole("combobox", { name: "이번에 사용할 계정" });
  await expect(account).toHaveValue("first-browser-login");
  await expect(account.locator("option:checked .turn-option-default")).toHaveText("Default");
  await expect(page.locator(".sidebar .brand").getByRole("button", { name: /종료/ })).toHaveCount(0);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("이 머신의 작업 폴더").fill(config.home);
  await dialog.getByLabel("채팅을 시작할 계정").selectOption("first-browser-login");
  await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const draftAddress = page.url();
  const thread = new URL(draftAddress).pathname.split("/").at(-1)!;
  const input = page.locator(".composer textarea");
  const model = page.getByRole("combobox", { name: "모델", exact: true });
  const executionAccount = () => page.evaluate(threadId => new Promise<string | undefined>((resolve, reject) => {
    (window as any).Meteor.apply("codexm.call", ["web.history", { thread_id: threadId, account: "first-browser-login" }, ""],
      { noRetry: true }, (error: Error | null, history: { executionAccount?: string }) => {
        if (error) reject(error);
        else resolve(history.executionAccount);
      });
  }), thread);
  async function checkLocked(message: string, label: string) {
    await expect.poll(() => !!release).toBe(true);
    await expect(input).toBeDisabled();
    await expect(input).toHaveValue(message);
    await expect(page.getByRole("button", { name: label, exact: true })).toBeDisabled();
    release!();
    release = undefined;
    await expect(input).toBeEditable();
    await expect(input).toHaveValue("");
  }
  const firstMessage = "GUI_FIXTURE_ACTIVE_BROWSER ACCOUNT_A";
  await input.fill(firstMessage);
  holdMode = "immediate";
  await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
  await checkLocked(firstMessage, "전달 중…");
  await expect.poll(executionAccount).toBe("first-browser-login");
  await expect(page.getByRole("button", { name: "현재 턴 중지" })).toBeVisible();
  const progress = page.locator(".turn").filter({ hasText: firstMessage }).last().locator(".turn-details");
  await expect(page.locator(".turn-details ~ .live-message").getByText("완료 전에도 보이는 답변", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const meteor = (window as any).Meteor, apply = meteor.apply;
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method !== "codexm.call" || args[0] !== "web.items") return apply.call(this, method, args, options, callback);
      if (args[1]?.cursor === "next-work-fixture") {
        meteor.apply = apply;
        queueMicrotask(() => callback(undefined, {
          data: [{ item: { id: "late-work-fixture", type: "dynamicToolCall", tool: "추가 작업 검증" } }],
        }));
        return;
      }
      return apply.call(this, method, args, options, (error: any, result: any) =>
        callback(error, error ? result : { ...result, nextCursor: "next-work-fixture" }));
    };
  });
  await progress.locator(":scope > summary").click();
  await expect(progress.getByText("추가 작업 검증", { exact: true })).toBeVisible();
  await progress.locator(":scope > summary").click();
  await expect(page.locator(".chat-header")).not.toContainText("현재 실행");
  await input.fill("계정 B에서 실행할 지시");
  await account.selectOption("second-browser-login");
  await expect(input).toHaveValue("계정 B에서 실행할 지시");
  await expect.poll(executionAccount).toBe("first-browser-login");
  await expect(model).toBeEnabled();
  await input.press("Enter");
  await expect.poll(executionAccount).toBe("second-browser-login");
  await expect(page).toHaveURL(draftAddress);

  const queueMessage = "이전 작업이 끝난 뒤 실행할 대기 입력";
  await account.selectOption("first-browser-login");
  await input.fill(queueMessage);
  await expect(model).toBeEnabled();
  holdMode = "queue";
  await input.press("ControlOrMeta+Enter");
  await checkLocked(queueMessage, "큐에 추가 중…");
  await expect(page.getByText("first-browser-login 계정의 입력을 큐에 추가했습니다. 이전 작업을 먼저 이어갑니다.")).toBeVisible();
  await expect.poll(executionAccount).toBe("first-browser-login");
  await expect(page.locator(".user-message").getByText(queueMessage, { exact: true })).toHaveCount(0);
  const queue = page.locator(".queue-preview");
  const summary = queue.locator(":scope > summary");
  const pauseQueue = queue.getByRole("button", { name: "전체 대기열 일시정지", exact: true });
  const resumeQueue = queue.getByRole("button", { name: "전체 대기열 재개", exact: true });
  const stop = page.getByRole("button", { name: "현재 턴 중지", exact: true });
  await expect(pauseQueue).toHaveCount(0);
  await expect(queue.getByRole("button", { name: "삭제", exact: true })).toHaveCount(0);
  await summary.click();
  const continuation = queue.locator(".queue-entry").filter({ hasText: "이전 작업 이어가기" });
  await expect(continuation).toContainText("진행 중");
  const queued = queue.locator(".queue-entry").filter({ has: page.getByRole("button", { name: "수정", exact: true }) });
  await expect(queued).toContainText("first-browser-login");
  await expect(queued.getByRole("button", { name: "삭제", exact: true })).toBeVisible();
  const pauseInput = queued.getByRole("button", { name: "이 입력 일시정지", exact: true });
  const resumeInput = queued.getByRole("button", { name: "이 입력 재개", exact: true });
  await pauseInput.click();
  await expect(resumeInput).toBeVisible();
  await expect(queue.locator(".queue-pause-status")).toHaveCount(0);
  await expect(continuation).toContainText("진행 중");
  await expect(pauseQueue).toHaveCSS("border-radius", "50%");
  const [rowBounds, buttonBounds] = await Promise.all([summary.boundingBox(), pauseQueue.boundingBox()]);
  expect(buttonBounds!.y).toBeGreaterThanOrEqual(rowBounds!.y);
  expect(buttonBounds!.y + buttonBounds!.height).toBeLessThanOrEqual(rowBounds!.y + rowBounds!.height);
  expect(rowBounds!.x + rowBounds!.width - buttonBounds!.x - buttonBounds!.width).toBeLessThan(12);
  await pauseQueue.click();
  await expect(resumeQueue).toBeVisible();
  await expect(stop).toBeEnabled();
  await queued.getByRole("button", { name: "수정", exact: true }).click();
  await page.getByLabel("대기 메시지 수정").fill("편집 후 대기한 입력");
  await page.getByRole("button", { name: "수정 저장", exact: true }).click();
  await expect(queued).toContainText("편집 후 대기한 입력");
  const removable = "일시정지 중 삭제할 입력";
  await input.fill(removable);
  await page.getByRole("button", { name: "큐에 추가", exact: true }).click();
  const added = queue.locator(".queue-entry").filter({ hasText: removable });
  await added.getByRole("button", { name: "삭제", exact: true }).click();
  await expect(added).toHaveCount(0);
  await expect(page.getByLabel("큐에서 뺀 메시지", { exact: true })).toHaveValue(removable);
  await page.getByRole("button", { name: "초안 버리기", exact: true }).click();
  await resumeQueue.click();
  await expect(pauseQueue).toBeVisible();
  await expect(resumeInput).toBeVisible();
  await resumeInput.click();
  await expect(pauseInput).toBeVisible();
  await expect(stop).toBeEnabled();

  await stop.click();
  const paused = queue.getByText("일시정지", { exact: true });
  await expect(paused).toBeVisible();
  await expect(continuation).toHaveCount(0);
  await expect(page.getByRole("button", { name: "현재 턴 중지", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(paused).toBeVisible();
  const later = "일시 중지 중에 등록한 입력";
  await input.fill(later);
  await page.getByRole("button", { name: "큐에 추가", exact: true }).click();
  await expect(input).toHaveValue("");
  await expect(page.getByText("대기 중인 입력 2개", { exact: true })).toBeVisible();
  await page.goto("about:blank");
  writeFileSync(join(fixture!, "release-model"), "continue only isolated fixtures", { mode: 0o600 });
  const queueFile = join(config.state, "..", "web-chat", "queue", thread + ".json");
  const pendingCount = () => {
    try { return JSON.parse(readFileSync(queueFile, "utf8")).filter((entry: {state: string}) => entry.state !== "held").length; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
  };
  // Let the detached worker poll while the queue is paused.
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect(pendingCount()).toBe(2);
  await page.goto(draftAddress);
  await expect(paused).toBeVisible();
  await expect(account).toHaveValue("first-browser-login");
  await expect(input).toHaveValue("");
  await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
  const continued = page.locator(".user-message").getByText("continue", { exact: true });
  await expect(continued).toHaveCount(1);
  await expect(paused).toBeVisible();
  expect(pendingCount()).toBe(2);
  await expect(resumeQueue).toHaveCount(0);
  await summary.click();
  await resumeQueue.click();
  await expect(paused).toHaveCount(0);
  await expect.poll(pendingCount).toBe(0);
  await expect(continued).toHaveCount(1);
  await expect(page.locator(".user-message p").filter({ hasText: /편집 후 대기한 입력|일시 중지 중에 등록한 입력/ }))
    .toHaveText(["편집 후 대기한 입력", later]);
  await expect(page.getByRole("status", { name: "현재 작업 상태" })).toHaveText("작업 완료");
  await input.fill("문장 안의 /exit");
  await expect(page.getByRole("option").filter({ hasText: /^\/exit/ })).toHaveCount(0);
  await input.fill("/exit");
  await input.press("Enter");
  const close = page.getByRole("dialog", { name: "채팅 실행 종료" });
  await expect(close.getByRole("button", { name: "취소" })).toBeFocused();
  await close.getByRole("button", { name: "취소" }).click();
  await expect(page).toHaveURL(draftAddress);
  await input.fill("/exit");
  await page.getByRole("button", { name: "즉시 실행", exact: true }).click();
  await close.getByRole("button", { name: "채팅 종료", exact: true }).click();
  await expect(page).toHaveURL(new URL("/", url!).href);
  await expect(page.getByText("이 채팅의 실행을 종료했습니다. 이제 보관하거나 다시 열 수 있습니다.")).toBeVisible();
  await page.locator(`#chat-sidebar a[href="/chat/${thread}"]`).click();
  await expect(page).toHaveURL(draftAddress);
  await expect(page.locator(".user-message").getByText(later, { exact: true })).toBeVisible();
  await expect(page.locator(".user-message").getByText("/exit", { exact: true })).toHaveCount(0);
});

test("exit from the browser waits for the GUI release receipt", async ({ page }) => {
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page);
  const link = page.locator(`#chat-sidebar a[href="/chat/${config.second}"]`).first();
  await expect(link).toBeVisible();
  await page.evaluate(thread => {
    const meteor = (window as any).Meteor;
    const apply = meteor.apply;
    const fixture = (window as any).__exitFixture = { status: "pending", requests: [] as unknown[] };
    const turnId = "gui-exit-current-turn";
    meteor.apply = function (method: string, args: any[], options: any, callback: any) {
      if (method !== "codexm.call" || args[1]?.thread_id !== thread) return apply.call(this, method, args, options, callback);
      if (args[0] === "web.history") {
        return apply.call(this, method, args, options, (error: any, result: any) => callback(error, error ? result : {
          ...result, webOnly: true, thread: { ...result.thread, externalOwner: true },
          delivery: { gui: true, state: "relay", turnId },
        }));
      }
      if (args[0] === "web.exit") {
        fixture.requests.push(args[1]);
        queueMicrotask(() => callback(null, { thread_id: thread, status: "pending", relay_id: "test-exit-receipt" }));
        return;
      }
      if (args[0] === "web.guiRelayStatus" && args[1].request_id === "test-exit-receipt") {
        queueMicrotask(() => callback(null, { status: fixture.status }));
        return;
      }
      return apply.call(this, method, args, options, callback);
    };
  }, config.second);
  await link.click();
  const address = new URL(`/chat/${config.second}`, url!).href;
  await expect(page).toHaveURL(address);
  const input = page.locator(".composer textarea");
  await input.fill("/exit");
  await input.press("Enter");
  const dialog = page.getByRole("dialog", { name: "채팅 실행 종료" });
  await dialog.getByRole("button", { name: "채팅 종료", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("GUI에서 이 채팅을 종료하는 중입니다…");
  await expect(page).toHaveURL(address);
  expect(await page.evaluate(() => (window as any).__exitFixture.requests)).toMatchObject([{ thread_id: config.second, turn_id: "gui-exit-current-turn" }]);
  await page.evaluate(() => { (window as any).__exitFixture.status = "accepted"; });
  await expect(page).toHaveURL(new URL("/", url!).href);
  await expect(page.getByText("이 채팅의 실행을 종료했습니다. 이제 보관하거나 다시 열 수 있습니다.")).toBeVisible();
});

test("chat settings sync across browser sessions while bulk settings apply to every chat", async ({ browser, page }) => {
  test.setTimeout(90_000);
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const another = await browser.newContext();
  async function login(target: Page, thread: string) {
    execFileSync(binary!, ["--config", config.config, "web", "--no-open"], {
      stdio: "pipe", env: { ...process.env, HOME: config.home },
    });
    await target.goto(url! + "/chat/" + thread);
    await target.getByLabel("로컬 접속 코드", { exact: true }).fill(readFileSync(join(config.state, "access"), "utf8").trim());
    await target.getByRole("button", { name: "연결", exact: true }).click();
    await expect(target.locator(".conversation")).toHaveAttribute("data-thread-id", thread);
  }
  const account = (target: Page) => target.getByRole("combobox", { name: "이번에 사용할 계정", exact: true });
  const model = (target: Page) => target.getByRole("combobox", { name: "모델", exact: true });
  const effort = (target: Page) => target.getByRole("combobox", { name: "Reasoning effort", exact: true });
  const fast = (target: Page) => target.getByRole("button", { name: "Fast 모드", exact: true });
  async function defaults() {
    await page.getByRole("button", { name: "설정", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("navigation").getByRole("button", { name: "전체 채팅", exact: true }).click();
    return dialog;
  }
  try {
    const other = await another.newPage();
    await page.addInitScript(thread => {
      const key = `codexm.chat-settings.owner.${thread}`;
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, JSON.stringify({ effort: { value: "high", revision: 0 } }));
      }
    }, config.thread);
    await login(page, config.thread);
    await login(other, config.second);
    const models = await page.evaluate(() => new Promise<ChatModel[]>((resolve, reject) =>
      (window as any).Meteor.apply("codexm.call", ["web.models", { account: "first-browser-login" }, ""], { noRetry: true },
        (error: Error | null, list: ChatModel[]) => error ? reject(error) : resolve(list))));
    const capable = models.find(option => option.fast && ["medium", "high"].every(value => option.efforts.includes(value)));
    const alternative = models.find(option => option.model !== capable?.model && option.efforts.includes("high"));
    expect(capable).toBeDefined();
    expect(alternative).toBeDefined();
    await model(page).selectOption(capable!.model);
    await expect(effort(page)).toHaveValue("high");
    await fast(page).click();
    await account(page).selectOption("second-browser-login");
    await expect(effort(page)).toHaveValue("high");
    await expect(fast(page)).toHaveAttribute("aria-pressed", "true");
    await model(page).selectOption(alternative!.model);
    await expect(effort(page)).toHaveValue("high");
    await expect(fast(page)).toHaveAttribute("aria-pressed", String(alternative!.fast === true));
    await model(other).selectOption(capable!.model);
    await effort(other).selectOption("high");
    await fast(other).click();

    const sameChat = await another.newPage();
    await sameChat.addInitScript(thread => {
      localStorage.setItem(`codexm.chat-settings.owner.${thread}`, JSON.stringify({
        account: { value: "first-browser-login", revision: 0 },
        effort: { value: "medium", revision: 0 },
      }));
    }, config.thread);
    await sameChat.goto(url + "/chat/" + config.thread);
    await expect(account(sameChat)).toHaveValue("second-browser-login");
    await expect(model(sameChat)).toHaveValue(alternative!.model);
    await expect(effort(sameChat)).toHaveValue("high");
    await expect(fast(sameChat)).toHaveAttribute("aria-pressed", String(alternative!.fast === true));
    await effort(sameChat).selectOption("medium");
    await expect(effort(page)).toHaveValue("medium");
    await expect(effort(other)).toHaveValue("high");
    await sameChat.reload();
    await expect(effort(sameChat)).toHaveValue("medium");
    await effort(sameChat).selectOption("high");
    await expect(effort(page)).toHaveValue("high");
    await sameChat.close();

    let dialog = await defaults();
    await expect(dialog.locator("option").filter({ hasText: /^(?:유지|채팅별)/ })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "전체 채팅에 적용", exact: true })).toBeDisabled();
    await dialog.getByRole("combobox", { name: "Fast 모드", exact: true }).selectOption("off");
    await dialog.getByRole("button", { name: "전체 채팅에 적용", exact: true }).click();
    await expect(dialog.getByText("선택한 항목을 전체 채팅에 적용했습니다.")).toBeVisible();
    await dialog.getByRole("button", { name: "닫기" }).click();
    await expect(fast(page)).toHaveAttribute("aria-pressed", "false");
    await expect(fast(other)).toHaveAttribute("aria-pressed", "false");
    await expect(account(page)).toHaveValue("second-browser-login");
    await expect(model(page)).toHaveValue(alternative!.model);
    await expect(effort(page)).toHaveValue("high");
    await expect(effort(other)).toHaveValue("high");

    dialog = await defaults();
    await dialog.getByRole("combobox", { name: "계정", exact: true }).selectOption("first-browser-login");
    await dialog.getByRole("combobox", { name: "모델", exact: true }).selectOption(capable!.model);
    await dialog.getByRole("combobox", { name: "Reasoning effort", exact: true }).selectOption("medium");
    await dialog.getByRole("combobox", { name: "Fast 모드", exact: true }).selectOption("on");
    await dialog.getByRole("button", { name: "전체 채팅에 적용", exact: true }).click();
    await expect(dialog.getByText("선택한 항목을 전체 채팅에 적용했습니다.")).toBeVisible();
    await dialog.getByRole("button", { name: "닫기" }).click();
    await other.reload();
    for (const target of [page, other]) {
      await expect(account(target)).toHaveValue("first-browser-login");
      await expect(model(target)).toHaveValue(capable!.model);
      await expect(effort(target)).toHaveValue("medium");
      await expect(fast(target)).toHaveAttribute("aria-pressed", "true");
    }
    await effort(page).selectOption("high");
    await account(page).selectOption("second-browser-login");
    await page.reload();
    await expect(effort(page)).toHaveValue("high");
    await expect(account(page)).toHaveValue("second-browser-login");
    await expect(effort(other)).toHaveValue("medium");
    await expect(account(other)).toHaveValue("first-browser-login");

    dialog = await defaults();
    const apply = dialog.getByRole("button", { name: "전체 채팅에 적용", exact: true });
    await expect(apply).toBeDisabled();
    // Reapplying the same value is another explicit reset of that field.
    await dialog.getByRole("combobox", { name: "계정", exact: true }).selectOption("first-browser-login");
    await apply.click();
    await expect(dialog.getByText("선택한 항목을 전체 채팅에 적용했습니다.")).toBeVisible();
    await dialog.getByRole("button", { name: "닫기" }).click();
    await expect(account(page)).toHaveValue("first-browser-login");
    await expect(effort(page)).toHaveValue("high");
    await account(page).selectOption("second-browser-login");
    await page.reload();
    await expect(account(page)).toHaveValue("second-browser-login");
    await expect(account(other)).toHaveValue("first-browser-login");

    await other.getByRole("button", { name: "새 채팅", exact: true }).click();
    const newChat = other.getByRole("dialog");
    await expect(newChat.getByLabel("채팅을 시작할 계정")).toHaveValue("first-browser-login");
    await newChat.getByRole("button", { name: "채팅 만들기" }).click();
    await expect(newChat).toHaveCount(0);
    await expect(other.locator(".conversation")).not.toHaveAttribute("data-thread-id", config.second);
    await expect(effort(other)).toHaveValue("medium");
    await expect(effort(other)).toBeEnabled();
    await other.evaluate(() => {
      const app = window as any, apply = app.Meteor.apply;
      app.sentSettings = [];
      app.Meteor.apply = function (...args: any[]) {
        if (args[0] === "codexm.call" && args[1][0] === "web.send") app.sentSettings.push(args[1][1]);
        return apply.apply(this, args);
      };
    });
    const message = other.getByRole("textbox", { name: "메시지", exact: true });
    for (const [label, text] of [["즉시 실행", "BULK_DEFAULT_IMMEDIATE"], ["큐에 추가", "BULK_DEFAULT_QUEUE"]]) {
      await message.fill(text);
      await other.getByRole("button", { name: label, exact: true }).click();
      await expect(other.locator(".user-message").getByText(text, { exact: true })).toBeVisible();
    }
    const sent = await other.evaluate(() => (window as any).sentSettings);
    expect(sent).toMatchObject(["immediate", "queue"].map(mode =>
      ({ mode, account: "first-browser-login", model: capable!.model, effort: "medium", service_tier: "fast" })));
  } finally { await another.close(); }
});

test("a new account can send after its models load even when the saved model is unavailable", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("채팅을 시작할 계정").selectOption("first-browser-login");
  await dialog.getByRole("button", { name: "채팅 만들기", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const address = page.url();
  const model = page.getByRole("combobox", { name: "모델", exact: true });
  const effort = page.getByRole("combobox", { name: "Reasoning effort", exact: true });
  const account = page.getByRole("combobox", { name: "이번에 사용할 계정", exact: true });
  const fast = page.getByRole("button", { name: "Fast 모드", exact: true });
  const input = page.getByRole("textbox", { name: "메시지", exact: true });
  const send = page.getByRole("button", { name: "즉시 실행", exact: true });
  const results = page.getByRole("status", { name: "현재 작업 상태", exact: true });
  const models = await page.evaluate(() => new Promise<ChatModel[]>((resolve, reject) =>
    (window as any).Meteor.apply("codexm.call", ["web.models", { account: "first-browser-login" }, ""], { noRetry: true },
      (error: Error | null, list: ChatModel[]) => error ? reject(error) : resolve(list))));
  const preferred = models.find(option => option.fast && option.efforts.includes("high"))!;
  const fallback = models.find(option => option.model !== preferred?.model && option.efforts.includes("medium"))!;
  expect(preferred).toBeDefined();
  expect(fallback).toBeDefined();
  await model.selectOption(preferred.model);
  await effort.selectOption("high");
  if (await fast.getAttribute("aria-pressed") !== "true") await fast.click();
  await expect(fast).toHaveAttribute("aria-pressed", "true");
  await input.fill("MODEL_PICKER_ORIGINAL_TURN");
  await send.click();
  await expect(page.locator(".user-message").getByText("MODEL_PICKER_ORIGINAL_TURN", { exact: true })).toBeVisible();
  await expect(results).toHaveText("작업 완료");

  // Model availability can differ by login. Keep the catalog behind the
  // account switch while the user tries to send, then return a valid subset.
  await page.evaluate((option: ChatModel) => {
    const app = window as any, apply = app.Meteor.apply;
    const pending: Array<() => void> = [];
    let ready = false;
    app.sentSettings = [];
    app.releaseModelList = () => { ready = true; pending.splice(0).forEach(deliver => deliver()); };
    app.Meteor.apply = function (name: string, params: any[], options: any, callback: any) {
      if (name === "codexm.call" && params[0] === "web.models" && params[1]?.account === "second-browser-login") {
        const deliver = () => queueMicrotask(() => callback(null, [option]));
        if (ready) deliver();
        else pending.push(deliver);
        return;
      }
      if (name === "codexm.call" && params[0] === "web.send") app.sentSettings.push(params[1]);
      return apply.call(this, name, params, options, callback);
    };
  }, { ...fallback, isDefault: true, defaultEffort: "medium", efforts: ["medium"], fast: false });

  await account.selectOption("second-browser-login");
  const prompt = "MODEL_PICKER_FALLBACK_TURN";
  await input.fill(prompt);
  await send.click();
  const waiting = page.getByText("선택한 계정의 모델 목록을 불러오는 중입니다.", { exact: true });
  await expect(waiting).toBeVisible();
  await expect(input).toHaveValue(prompt);
  expect(await page.evaluate(() => (window as any).sentSettings)).toHaveLength(0);

  await page.evaluate(() => (window as any).releaseModelList());
  await expect(waiting).toHaveCount(0);
  await expect(model).toHaveValue(fallback.model);
  await expect(effort).toHaveValue("medium");
  await expect(fast).toHaveAttribute("aria-pressed", "false");
  await send.click();
  await expect(page.locator(".user-message").getByText(prompt, { exact: true })).toBeVisible();
  await expect(results).toHaveText("작업 완료");
  await input.fill("MODEL_PICKER_FALLBACK_QUEUE");
  await page.getByRole("button", { name: "큐에 추가", exact: true }).click();
  await expect(page.locator(".user-message").getByText("MODEL_PICKER_FALLBACK_QUEUE", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(address);
  expect(await page.evaluate(() => (window as any).sentSettings)).toMatchObject(["immediate", "queue"].map(mode =>
    ({ mode, account: "second-browser-login", model: fallback.model, effort: "medium", service_tier: "default" })));

  await account.selectOption("first-browser-login");
  await expect(model).toHaveValue(preferred.model);
  await expect(effort).toHaveValue("high");
  await expect(fast).toHaveAttribute("aria-pressed", "true");
});

test("usage bars open a mobile schedule and redeem only the confirmed coupon", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const when = Math.floor(Date.now() / 1000);
      const app = window as any;
      const wait = setInterval(() => {
        if (!app.Meteor?.apply) return;
        clearInterval(wait);
        const original = app.Meteor.apply;
        const requests: unknown[] = app.resetRequests = [];
        app.Meteor.apply = function (name: string, args: any[], options: unknown, callback: (err: unknown, result: unknown) => void) {
          if (name === "codexm.call" && args[0] === "web.usage") {
            const available = requests.length === 0;
            const credit = { id: "fixture-credit", resetType: "codexRateLimits", status: "available", expiresAt: when + 9000, title: "테스트 리셋" };
            queueMicrotask(() => callback(null, {
              fiveHour: available ? 21 : 100, week: 67,
              fiveHourResetsAt: when + 3600, weekResetsAt: when + 604800, revision: "fixture-revision",
              loading: false, resetCredits: { availableCount: available ? 1 : 0, credits: available ? [credit] : [] },
            }));
            return;
          }
          if (name === "codexm.call" && args[0] === "web.usageReset") {
            requests.push({ params: args[1], operation: args[2] });
            queueMicrotask(() => callback(null, { outcome: "reset" }));
            return;
          }
          return original.call(this, name, args, options, callback);
        };
      }, 5);
    });
    await openFixture(page);
    const account = page.getByRole("combobox", { name: "이번에 사용할 계정", exact: true });
    await account.selectOption("second-browser-login");
    await account.selectOption("first-browser-login");
    const chart = page.getByRole("button", { name: "사용량 및 리셋 쿠폰", exact: true });
    await expect(chart).toContainText("21%");
    await chart.tap();
    const dialog = page.getByRole("dialog", { name: "사용량 및 리셋 쿠폰" });
    await expect(dialog.getByLabel("다음 초기화 일정").locator("time")).toHaveCount(2);
    const credit = dialog.getByRole("listitem").filter({ hasText: "테스트 리셋" });
    await expect(credit.locator("time")).toBeVisible();
    await expect(dialog.getByText("1장 사용 가능", { exact: true })).toBeVisible();
    const use = credit.getByRole("button", { name: "사용", exact: true });
    await use.tap();
    await expect(dialog.getByRole("button", { name: "취소", exact: true })).toBeFocused();
    expect(await page.evaluate(() => (window as any).resetRequests)).toEqual([]);
    await dialog.getByRole("button", { name: "취소", exact: true }).tap();
    await use.tap();
    await dialog.getByRole("button", { name: "쿠폰 사용 확인", exact: true }).tap();
    await expect(dialog.getByRole("status").filter({ hasText: "리셋 쿠폰을 사용했습니다." })).toBeVisible();
    await expect(dialog.getByText("5시간 · 100% 남음")).toBeVisible();
    await expect(dialog.getByText("사용 가능한 리셋 쿠폰이 없습니다.")).toBeVisible();
    expect(await page.evaluate(() => (window as any).resetRequests)).toEqual([{
      params: { account: "first-browser-login", usage_revision: "fixture-revision", credit_id: "fixture-credit" },
      operation: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }]);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  } finally { await context.close(); }
});

test("sending while reading keeps the visible message until the reader jumps to the bottom", async ({ page }) => {
  const { thread } = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page, url + "/chat/" + thread);
  const transcript = page.getByLabel("대화 내용", { exact: true });
  const marker = transcript.getByText("페이지 이력 22", { exact: true });
  const jump = page.getByRole("button", { name: "맨 아래로", exact: true });
  const input = page.getByRole("textbox", { name: "메시지", exact: true });
  const offset = () => marker.evaluate(el =>
    el.getBoundingClientRect().top - el.closest(".message-scroll")!.getBoundingClientRect().top);
  await expect(input).toBeEditable();
  await marker.evaluate(el => {
    const pane = el.closest(".message-scroll")!;
    pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 40;
  });
  await expect(jump).toBeVisible();
  const before = await offset();
  expect(Math.abs(before - 40)).toBeLessThan(2);
  const displacement = async () => Math.abs(await offset() - before);

  async function send(button: string, text: string) {
    await input.fill(text);
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect(input).toHaveValue("");
    const turn = transcript.locator("article.turn").filter({ has: page.getByText(text, { exact: true }) });
    await expect(turn.getByRole("heading", { name: "작업을 확인했습니다" })).toBeAttached();
  }
  await send("즉시 실행", "READING_POSITION_DIRECT");
  await expect.poll(displacement).toBeLessThan(2);
  await send("큐에 추가", "READING_POSITION_QUEUE");
  await expect.poll(displacement).toBeLessThan(2);
  await jump.click();
  await send("즉시 실행", "READING_POSITION_FOLLOW");
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3);
  await expect(jump).toHaveCount(0);
});

test("sidebar searches titles before ten recent exchanges and downloads the entire conversation", async ({ page }) => {
  const data = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  await openFixture(page, url! + "/chat/" + data.thread);
  const search = page.getByLabel("채팅 검색", { exact: true });
  const sidebar = page.getByLabel("채팅 목록", { exact: true });
  const recent = sidebar.locator(".recent-search");
  const row = '[data-chat-thread="' + data.thread + '"]';
  await expect(page.locator("#chat-transcript article.turn").first()).toBeVisible();
  await search.fill("이력");
  await expect(sidebar.locator(":scope > " + row)).toBeVisible();
  await expect(recent.locator('[data-chat-thread="' + data.catchup + '"]')).toBeVisible();
  await expect(sidebar.locator(row)).toHaveCount(1);
  await search.fill("페이지 이력 17");
  await expect(recent.locator(row)).toBeVisible();
  await search.fill("페이지 이력 16");
  await expect(recent.getByRole("status")).toHaveText("0개 채팅");
  await expect(sidebar.locator(row)).toHaveCount(0);
  await search.fill("페이지 이력 18");
  await search.fill("구조화된 응답");
  await expect(recent.locator(row)).toBeVisible();
  await page.getByRole("button", { name: "검색어 지우기" }).click();
  await expect(search).toHaveValue("");
  await expect(recent).toHaveCount(0);
  await search.fill("페이지 이력");
  await page.reload();
  await expect(search).toHaveValue("");
  await expect(recent).toHaveCount(0);

  await page.getByRole("button", { name: "채팅 메뉴", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "전체 대화 MD 다운로드" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toContain("긴 이력 페이지 테스트");
  const source = readFileSync(await file.path(), "utf8");
  expect(source.match(/페이지 이력 \d{2}/g)).toEqual(Array.from({ length: 26 }, (_, i) => "페이지 이력 " + String(i + 1).padStart(2, "0")));
  expect(source.match(/구조화된 응답/g)).toHaveLength(26);
  expect(source).toContain("**구조화된 응답**");
  expect(source).toContain("첨부 파일");
  expect(source).not.toContain("commandExecution");
});

test("idle account button updates another browser without changing a running chat or native default", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const config = JSON.parse(readFileSync(join(fixture!, "fixture.json"), "utf8"));
  const other = await browser.newPage();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const account = (p: Page) => p.getByRole("combobox", { name: "이번에 사용할 계정", exact: true });
  const first = "first-browser-login", second = "second-browser-login";
  try {
    await openFixture(other, url! + "/chat/" + config.thread);
    await expect(account(other)).toBeEnabled();
    await account(other).selectOption(first);
    await expect(account(other)).toHaveValue(first);
    await openFixture(page);
    await button("새 채팅").click();
    await page.getByLabel("채팅을 시작할 계정").selectOption(first);
    await button("채팅 만들기").click();
    await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
    await page.getByRole("textbox", { name: "메시지", exact: true }).fill("GUI_FIXTURE_ACTIVE_IDLE_ACCOUNT");
    await button("즉시 실행").click();
    await expect(button("현재 턴 중지")).toBeEnabled();
    await button("설정").click();
    const modal = page.getByRole("dialog", { name: "설정", exact: true });
    await modal.getByRole("button", { name: "계정 관리", exact: true }).click();
    const row = (name: string) => modal.getByRole("region", { name: name + " 계정", exact: true });
    const apply = row(second).getByRole("button", { name: "이 계정으로 일괄 변경" });
    page.once("dialog", d => d.dismiss());
    await apply.click();
    await expect(account(other)).toHaveValue(first);
    page.once("dialog", d => d.accept());
    await apply.click();
    await expect(row(second)).toContainText(/[1-9]\d*개 적용 · 작업 중 [1-9]\d*개 제외/, { timeout: 35_000 });
    await expect(row(first).getByRole("button", { name: "기본 계정으로 지정" })).toBeDisabled();
    await expect(account(other)).toHaveValue(second);
    await modal.getByRole("button", { name: "닫기" }).click();
    await expect(account(page)).toHaveValue(first);
    await expect(button("현재 턴 중지")).toBeEnabled();
    await button("현재 턴 중지").click();
    await other.reload();
    await expect(account(other)).toHaveValue(second);
    await account(other).selectOption(first);
    await expect(account(other)).toHaveValue(first);
  } finally { await other.close(); }
});
