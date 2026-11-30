import { useEffect, useMemo, type RefObject } from "react";
import type { ChatThread } from "../contracts/web";
import { connectionAvailable } from "../../client/data";

const freshFor = 60_000;
const version = (chat: ChatThread) => `${chat.updatedAt}:${!!chat.archived}`;
type Check = { version: string; after: number; misses: number };

export function useHistoryPrefetch(
  list: RefObject<HTMLDivElement | null>,
  chats: ChatThread[],
  selected: string,
  sidebarOpen: boolean,
  enabled: boolean,
  principal: string,
  prefetch: (chat: ChatThread) => Promise<boolean>,
) {
  const state = useMemo(() => ({ checks: new Map<string, Check>(), running: false }), [principal]);
  useEffect(() => {
    const root = list.current;
    if (!enabled || !root || !chats.length) return;
    const visible = new Set<string>();
    const observing = sidebarOpen && typeof IntersectionObserver !== "undefined";
    const eligible = chats.filter(chat => chat.id !== selected);
    const nearby = eligible.slice(0, sidebarOpen ? 8 : 4);
    let stopped = false;

    async function next() {
      if (stopped || state.running || document.visibilityState === "hidden" || !connectionAvailable()) return;
      const candidates = observing ? eligible.filter(chat => visible.has(chat.id)) : nearby;
      const now = Date.now();
      const chat = candidates.find(candidate => {
        const previous = state.checks.get(candidate.id);
        return !previous || previous.version !== version(candidate) || previous.after <= now;
      });
      if (!chat) return;
      state.running = true;
      let fresh = false;
      try { fresh = await prefetch(chat); }
      finally {
        const previous = state.checks.get(chat.id);
        const stamp = version(chat);
        const misses = fresh ? 0 : (previous?.version === stamp ? previous.misses : 0) + 1;
        const delay = fresh ? freshFor : Math.min(30_000, 1500 * 2 ** misses);
        state.checks.delete(chat.id);
        state.checks.set(chat.id, { version: stamp, after: Date.now() + delay, misses });
        if (state.checks.size > 128) state.checks.delete(state.checks.keys().next().value!);
        state.running = false;
      }
    }

    const observer = observing ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.chatThread;
        if (!id) continue;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      void next();
    }, { root, rootMargin: "64px 0px" }) : undefined;
    if (observer) {
      for (const row of root.querySelectorAll("[data-chat-thread]")) observer.observe(row);
    }
    const timer = setInterval(next, 350);
    document.addEventListener("visibilitychange", next);
    void next();
    return () => {
      stopped = true;
      observer?.disconnect();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", next);
    };
  }, [list, chats, selected, sidebarOpen, enabled, state, prefetch]);
}
