import { existsSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { conversationItems, displayNativeInput, inputText, placeRelayedInputs, searchText } from "../imports/contracts/conversation";
import { artifactURL, attributedTurnItems, chatTitle, type ChatItem, type ChatThread, type ChatTurn,
  type ChatHistoryPage, type RelayedInput, type MemberAppearance } from "../imports/contracts/web";
import type { ChatHistoryCache } from "./history-cache";
import type { BridgeClient } from "./bridge";

export type Page = ChatHistoryPage & { relayedInputs?: RelayedInput[] | null };
type ReadPage = (cursor: string) => Promise<Page>;
export type SearchUpdate = { threads: ChatThread[]; checked: number; missed: number; done: boolean };

export function transcriptReader(cache: ChatHistoryCache, bridge: BridgeClient, state: string,
  principal: string, browser: string, thread: string, revision: string, stopped: () => boolean, exporting = false): ReadPage {
  // Relay and goal-only inputs live outside the native page. Get these through
  // the same authenticated projection used when opening a conversation.
  const withMetadata = exporting || existsSync(join(state, "..", "web-chat", "goal-inputs", thread)) ||
    existsSync(join(state, "..", "native-cli", "gui-relay", thread));
  return async cursor => {
    if (stopped()) throw new Error("cancelled");
    if (cursor || !withMetadata) {
      const cached = await cache.snapshot(thread, revision, cursor);
      if (cached) return cached;
    }
    if (stopped()) throw new Error("cancelled");
    const request = { thread_id: thread, cursor, web_principal: principal, account: "default" };
    const page = await cache.read(request, version => {
      if (stopped()) throw new Error("cancelled");
      return bridge.call("web.history", { ...request, history_revision: version }, browser);
    });
    if (page.thread?.id !== thread || !Array.isArray(page.turns)) throw new Error("incomplete history");
    return { turns: page.turns, nextCursor: page.nextCursor, relayedInputs: page.relayedInputs };
  };
}

// Newest page first, oldest turn first inside each page. Never follow a stale
// or cyclic continuation and never report a truncated export as complete.
export async function* transcriptPages(read: ReadPage, stopped: () => boolean) {
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor = "";
  let inputs: RelayedInput[] = [];
  while (!stopped()) {
    const page = await read(cursor);
    if (stopped()) return;
    if (!cursor) inputs = page.relayedInputs ?? [];
    const next = page.nextCursor;
    if (next != null && (!next || cursors.has(next) || !page.turns.length)) throw new Error("invalid history cursor");
    if (cursor && !page.turns.length) throw new Error("missing history page");
    for (const turn of page.turns) {
      if (!turn.id || ids.has(turn.id)) throw new Error("history changed");
      ids.add(turn.id);
    }
    const { relayedByTurn, after } = placeRelayedInputs(page.turns, inputs, !!next, !!cursor);
    if (inputs.length) {
      const used = new Set([...after, ...Array.from(relayedByTurn.values()).flat()].map(i => i.id));
      inputs = inputs.filter(i => !used.has(i.id));
    }
    yield { turns: page.turns, relayedByTurn, after };
    if (!next) return;
    cursors.add(next);
    cursor = next;
  }
}

function messageText(item: ChatItem) {
  switch (item.type) {
    case "userMessage": return displayNativeInput(inputText(item.content));
    case "agentMessage": case "plan": return item.text ?? "";
    case "exitedReviewMode": return typeof item.review === "string" ? item.review : item.text ?? "";
    default: return "";
  }
}

export async function matchesRecent(read: ReadPage, needle: string, stopped: () => boolean) {
  let remaining = 10;
  for await (const { turns, relayedByTurn, after } of transcriptPages(read, stopped)) {
    if (after.some(input => searchText(input.text).includes(needle))) return true;
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      const { messages } = conversationItems(turn, relayedByTurn.get(turn.id));
      if (!messages.some(item => item.type === "userMessage" || item.type === "agentMessage" ||
        item.type === "plan" || item.type === "exitedReviewMode")) continue;
      if (messages.some(item => searchText(messageText(item)).includes(needle))) return true;
      if (--remaining === 0) return false;
    }
  }
  return false;
}

export async function searchConversations(threads: AsyncIterable<ChatThread>, needle: string,
  reader: (thread: string) => ReadPage, stopped: () => boolean, emit: (update: SearchUpdate) => void) {
  let checked = 0, missed = 0, last = Date.now();
  const seen = new Set<string>();
  let batch: ChatThread[] = [];
  for await (const chat of threads) {
    if (stopped()) return;
    if (seen.has(chat.id) || searchText(chatTitle(chat)).includes(needle)) continue;
    seen.add(chat.id);
    try {
      if (await matchesRecent(reader(chat.id), needle, stopped)) batch.push(chat);
    } catch { missed++; }
    if (stopped()) return;
    checked++;
    if (batch.length >= 8 || Date.now() - last >= 100 || (batch.length && checked <= 3)) {
      emit({ threads: batch, checked, missed, done: false });
      batch = [];
      last = Date.now();
    }
    if (checked % 8 === 0) await yieldToIO();
  }
  if (!stopped()) emit({ threads: batch, checked, missed, done: true });
}

export function turnMarkdown(thread: string, origin: string, turn: ChatTurn, inputs: RelayedInput[] | undefined,
  legacy: MemberAppearance["legacy"]) {
  const { messages, inputAfter } = conversationItems(turn, inputs);
  const lines: string[] = [];
  for (const { item, author } of attributedTurnItems(messages, legacy)) {
    const label = item.type === "userMessage" ? "사용자" : item.type === "plan" ? "계획" :
      item.type === "exitedReviewMode" ? "리뷰 결과" : item.phase === "commentary" ? "진행 상황" : "답변";
    const text = messageText(item);
    if (!text) continue;
    const at = item.startedAtMs || item.completedAtMs || inputAfter[item.id]?.at;
    const when = at && Number.isFinite(new Date(at).valueOf()) ? " · " + new Date(at).toISOString() : "";
    lines.push("## " + label + (author ? " (" + author.name + ")" : "") + when + "\n\n" + text + "\n\n");
  }
  for (const file of turn.artifacts ?? []) {
    const name = file.name.replace(/[\r\n[\]\\]/g, " ");
    lines.push("[첨부 파일 · " + name + "](" + origin + artifactURL(thread, file.id) + ")\n\n");
  }
  if (turn.error?.message) lines.push("**오류** " + turn.error.message + "\n\n");
  return lines.join("");
}
