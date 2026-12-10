import type { ChatHistoryPage, ChatHistoryUpdate, HistoryBasis, RelayedInput } from "../contracts/web";

export type Transcript = ChatHistoryPage & { relayedInputs?: RelayedInput[] | null; olderCursors?: string[] };

// Only keep a few native pages together. A single native page is always
// readable, even when one unusually large answer exceeds the combining budget.
export const historyWindowBytes = 2 * 1024 * 1024;
const sizes = new WeakMap<object, number>();
function objectBytes(value: unknown): number {
  if (typeof value === "string") return value.length * 2 + 16;
  if (!value || typeof value !== "object") return 8;
  const saved = sizes.get(value);
  if (saved !== undefined) return saved;
  let bytes = 32;
  for (const [key, child] of Object.entries(value)) bytes += 16 + key.length * 2 + objectBytes(child);
  sizes.set(value, bytes);
  return bytes;
}

export function transcriptBytes(page: Transcript) {
  return objectBytes(page.turns) + objectBytes(page.relayedInputs);
}

export function fitsHistoryWindow(page: Transcript) {
  return page.turns.length <= 32 && transcriptBytes(page) <= historyWindowBytes;
}

export function transcriptBasis(page?: Transcript): HistoryBasis {
  return { revision: page?.sync?.revision, turns: page?.sync?.order ?? [], relayDigest: page?.sync?.relayDigest };
}

export function updateTranscript(previous: Transcript | undefined, update: ChatHistoryUpdate): Transcript | undefined {
  const sync = update.sync;
  const relayedInputs = sync?.relayDigest && sync.relayDigest === previous?.sync?.relayDigest
    ? previous.relayedInputs : update.relayedInputs;
  if (sync?.unchanged) {
    if (!previous || previous.sync?.revision !== sync.revision) return;
    return { ...previous, sync: { ...sync, order: previous.sync?.order }, relayedInputs };
  }

  let latest = update.turns ?? [];
  if (sync?.order) {
    const received = new Map(latest.map(turn => [turn.id, turn]));
    const known = new Map(previous?.sync?.order?.map(turn => [turn.id, turn.digest]));
    const existing = new Map(previous?.turns.map(turn => [turn.id, turn]));
    latest = [];
    for (const { id, digest } of sync.order) {
      const turn = received.get(id) ?? (known.get(id) === digest ? existing.get(id) : undefined);
      if (!turn) return;
      latest.push(turn);
    }
  }

  // Previous pages survive a moving latest window while the windows overlap.
  // A long offline gap requires the new cursor so no turns are skipped.
  const prefix = latest.length ? previous?.turns.findIndex(turn => turn.id === latest[0].id) ?? -1 : -1;
  const combined = prefix > 0 && previous ? [...previous.turns.slice(0, prefix), ...latest] : undefined;
  const keepPrefix = !!combined && fitsHistoryWindow({ turns: combined, relayedInputs });
  const turns = keepPrefix ? combined : latest;
  const prior = previous?.turns;
  return {
    turns: prior?.length === turns.length && turns.every((turn, i) => turn === prior[i]) ? prior : turns,
    nextCursor: keepPrefix ? previous?.nextCursor : update.nextCursor,
    olderCursors: keepPrefix ? previous?.olderCursors : undefined,
    sync,
    relayedInputs,
  };
}

export class RecentHistory {
  private readonly pages = new Map<string, { page: Transcript; size: number }>();
  private bytes = 0;

  constructor(private readonly maxPages = 12, private readonly maxBytes = 16 * 1024 * 1024) {}

  peek(thread: string) { return this.pages.get(thread)?.page; }

  retain(thread: string, page: Transcript) {
    const size = transcriptBytes(page);
    this.forget(thread);
    if (size > this.maxBytes) return size;
    this.pages.set(thread, { page, size });
    this.bytes += size;
    for (const key of this.pages.keys()) {
      if (this.pages.size <= this.maxPages && this.bytes <= this.maxBytes) break;
      this.forget(key);
    }
    return size;
  }

  forget(thread: string) {
    this.bytes -= this.pages.get(thread)?.size ?? 0;
    this.pages.delete(thread);
  }

  clear() { this.pages.clear(); this.bytes = 0; }
}
