import { orderTurnItems, type ChatTurn, type RelayedInput, type ChatItem } from "./web";

export const searchText = (text: string) => text.normalize("NFC").toLowerCase();

export function inputText(content?: Array<{type: string; text?: string}>) {
  return (content || []).map(part => part.text || (part.type === "image" || part.type === "localImage" ? "[이미지 첨부]" :
    ["audio", "localAudio", "file", "localFile", "video", "localVideo"].includes(part.type) ? "[파일 첨부]" : "")).filter(Boolean).join("\n");
}

export function displayNativeInput(text: string) {
  if (!/&#(?:x20|32);/i.test(text)) return text;
  let fence = "";
  return text.replace(/^[^\r\n]+/gm, line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && (!fence || marker[1].startsWith(fence) && !marker[2].trim())) {
      fence = fence ? "" : marker[1];
      return line;
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return line;
    // The desktop editor can store trailing spaces as numeric entities.
    return line.replace(/(?<!\\)(?:&#(?:x20|32);)+(?=[ \t]*$)/i, spaces => spaces.replace(/&#(?:x20|32);/gi, " "));
  });
}

export function placeRelayedInputs(turns: ChatTurn[], relayedInputs?: RelayedInput[] | null, hasOlder = false, pastPage = false) {
  const relayedByTurn = new Map<string, RelayedInput[]>();
  const after: RelayedInput[] = [];
  const newestFirst = [...turns].reverse();
  for (const input of relayedInputs ?? []) {
    const sent = Math.floor(input.sentAt / 1000);
    const accepted = Math.floor(input.acceptedAt / 1000);
    const observed = turns.find(turn => turn.id === input.observedTurnId);
    if (!observed && pastPage && turns.at(-1)?.completedAt != null && sent > turns.at(-1)!.completedAt!) continue;
    if (!observed && hasOlder && turns[0]?.startedAt != null && sent < turns[0].startedAt) continue;
    // The GUI acknowledgement identifies the chat. If the turn changed
    // during delivery, use its native time range to place the message.
    const turn = observed && (input.afterItemId || observed.completedAt == null || observed.completedAt >= accepted) ? observed :
      newestFirst.find(turn => turn.startedAt != null && turn.startedAt <= accepted &&
        (turn.completedAt == null || turn.completedAt >= sent)) ?? observed ??
        turns.find(turn => turn.startedAt != null && turn.startedAt > accepted);
    if (turn) {
      const messages = relayedByTurn.get(turn.id) ?? [];
      messages.push(input);
      relayedByTurn.set(turn.id, messages);
    } else if (!pastPage) {
      after.push(input);
    }
  }
  return { relayedByTurn, after };
}

export function conversationItems(turn: ChatTurn, inputs: RelayedInput[] = []) {
  const native = turn.items.filter(item => item.type === "userMessage" || item.type === "fileOutput" || item.type === "contextCompaction" ||
    item.type === "exitedReviewMode" || (item.type === "agentMessage" || item.type === "plan") && item.text);
  const inputAfter = { ...turn.inputAfter };
  const extra = inputs.map((input): ChatItem => {
    if (input.afterItemId && input.observedTurnId === turn.id) {
      inputAfter[input.id] = { itemId: input.afterItemId, at: input.acceptedAt };
    }
    return { id: input.id, type: "userMessage", startedAtMs: input.sentAt, content: [{ type: "text", text: input.text }] };
  });
  const firstReply = native.findIndex(item => item.type !== "userMessage");
  const insertInputs = firstReply < 0 ? native.length : firstReply;
  const messages = orderTurnItems(extra.length ? [...native.slice(0, insertInputs), ...extra, ...native.slice(insertInputs)] : native, inputAfter);
  return { native, messages, inputAfter };
}
