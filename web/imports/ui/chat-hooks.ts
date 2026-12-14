import { EJSON } from "meteor/ejson";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call, connectionAvailable, method, watchChatHistory } from "../../client/data";
import { emptyMemberAppearance, mergeTurns, workingActivity, type ChatActivitySnapshot, type ChatHistory, type ChatHistoryPage, type ChatHistoryUpdate, type Catalog, type CatalogSection, type ChatModel, type ChatThread, type MemberAppearance } from "../contracts/web";
import { forgetBrowserHistory, readBrowserHistory, saveBrowserHistory } from "./browser-history";
import { fitsHistoryWindow, RecentHistory, transcriptBasis, updateTranscript, type Transcript } from "./recent-history";

export function useChatActivity(enabled: boolean, thread: string, account: string) {
  const [observation, setObservation] = useState<{ thread: string; account: string; snapshot: ChatActivitySnapshot }>();
  useEffect(() => {
    if (!enabled) {
      setObservation(undefined);
      return;
    }
    let active = true;
    let sampling = false;
    let timer: ReturnType<typeof setTimeout>;
    const sample = async () => {
      if (!active || sampling || document.visibilityState === "hidden") return;
      clearTimeout(timer);
      if (!connectionAvailable()) {
        timer = setTimeout(sample, 1500);
        return;
      }
      sampling = true;
      let delay = 1500;
      try {
        const snapshot = await call<ChatActivitySnapshot>("web.activity", { thread_id: thread, account });
        if (!active) return;
        // A streamed reply can be large. Compare with the last observation
        // in place instead of retaining a second serialized transcript.
        setObservation(previous => previous?.thread === thread && previous.account === account &&
          EJSON.equals(previous.snapshot, snapshot) ? previous : { thread, account, snapshot });
        const selected = snapshot.threads[thread];
        if (workingActivity(selected) || selected?.state === "waiting") delay = selected?.source === "web" ? 350 : 1000;
      } catch {
        if (active && connectionAvailable()) setObservation(undefined);
      } finally {
        sampling = false;
        if (active) timer = setTimeout(sample, delay);
      }
    };
    document.addEventListener("visibilitychange", sample);
    void sample();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sample);
    };
  }, [enabled, thread, account]);
  const selected = enabled && observation?.thread === thread && observation.account === account ? observation.snapshot : undefined;
  return {
    threads: enabled ? observation?.snapshot.threads : undefined,
    writersKnown: enabled && !!observation?.snapshot.writersKnown,
    turn: selected?.turn,
    accountTurn: selected?.accountTurn ? selected.turn : undefined,
    pending: selected?.pending,
    prediction: selected?.prediction,
    contextUsage: selected?.contextUsage,
  };
}

export function useChatModels(enabled: boolean, account: string, generation?: number) {
  const [result, setResult] = useState<{ account: string; generation?: number; models: ChatModel[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setResult(undefined);
    void call<ChatModel[]>("web.models", { account }).then(models => {
      if (active) setResult({ account, generation, models });
    }).catch(error => {
      if (active) setResult({ account, generation, models: [], error: (error as Error).message });
    });
    return () => { active = false; };
  }, [enabled, account, generation, attempt]);
  const current = result?.account === account && result.generation === generation ? result : undefined;
  return {
    models: current?.models ?? [],
    error: current?.error,
    loading: enabled && !current,
    retry: () => setAttempt(previous => previous + 1),
  };
}

export function useCatalog(ready: boolean, search: string, project: string, section: CatalogSection, openThread: string, online: boolean) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const query = JSON.stringify([search, project, section]);
  const [position, setPosition] = useState({ query, cursor: "" });
  const cursor = position.query === query ? position.cursor : "";
  const generation = useRef(0), busy = useRef(false);
  const refresh = useCallback(async () => {
    if (!ready || !connectionAvailable() || busy.current) return;
    const epoch = generation.current;
    busy.current = true;
    setLoading(true);
    try {
      const page = await call<Catalog>("web.catalog", { search, project_id: project, section, cursor });
      if (epoch !== generation.current) return;
      if (cursor && !page.threads.length) setPosition({ query, cursor: "" });
      else setCatalog(page);
      setError("");
    } catch (reason) {
      if (epoch === generation.current && connectionAvailable()) setError((reason as Error).message);
    } finally {
      if (epoch === generation.current) { busy.current = false; setLoading(false); }
    }
  }, [ready, search, project, section, query, cursor]);
  const refreshList = useRef(refresh);
  refreshList.current = refresh;
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    void method("codexm.refreshCatalog", []).then(() => {
      if (!cancelled) void refreshList.current();
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [online, openThread]);
  useEffect(() => {
    // A changed filter always starts at the head, including when switching back.
    setPosition(old => old.query === query ? old : { query, cursor: "" });
  }, [query]);
  useEffect(() => {
    busy.current = false;
    setCatalog(previous => ready && previous ? { ...previous, threads: [], nextCursor: null, previousCursor: null } : undefined);
    setError("");
    setLoading(ready);
    if (!ready) return;
    const initial = setTimeout(() => void refresh(), search && !cursor ? 200 : 0);
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 7000);
    return () => { clearTimeout(initial); clearInterval(timer); generation.current++; busy.current = false; };
  }, [refresh, ready, search, cursor]);
  return { catalog, error, loading, refresh, go: (next: string) => setPosition({ query, cursor: next }) };
}

function cachedPage(thread: string, cursor?: string) {
  return method<ChatHistoryPage | null>("codexm.cachedHistory", [{ thread_id: thread, cursor, ...(!cursor && { history_basis: { turns: [] } }) }]).catch(() => null);
}

type HistoryView = { key: string; page?: Transcript; metadata: ChatHistoryUpdate; checkingCache: boolean; refreshing: boolean; older: boolean; dirty?: boolean; navigation: number };
type OlderPage = { key: string; page: ChatHistoryPage; cursors: string[] };

export function useChatHistory(ready: boolean, chat: ChatThread | null, account: string, online: boolean,
  principal: string, historyScope: string) {
  const thread = chat?.id ?? "";
  const appearanceKey = ready && thread ? `${principal}:${historyScope}:${thread}` : "";
  const key = appearanceKey ? `${appearanceKey}:${account}` : "";
  // Speculative pages cannot evict the conversations and older pages the
  // user has already read. Both stores are scoped to the logged-in web user.
  const cache = useMemo(() => ({ viewed: new RecentHistory(4, 4 * 1024 * 1024), prefetched: new RecentHistory(4, 1024 * 1024) }),
    [principal, historyScope]);
  const scope = useRef(cache);
  scope.current = cache;
  const [current, setCurrent] = useState<{ key: string; history: ChatHistory }>();
  const [appearance, setAppearance] = useState<{ key: string; value: MemberAppearance }>();
  const [error, setError] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderPage, setOlderPage] = useState<OlderPage>();
  const past = olderPage?.key === key ? olderPage : undefined;
  const [olderRevision, setOlderRevision] = useState(0);
  const view = useRef<HistoryView>(null);
  const lastRead = useRef(0);
  const selected = useRef(chat);
  selected.current = chat;
  const cached = useCallback((id: string) => cache.prefetched.peek(id) ?? cache.viewed.peek(id), [cache]);

  const publish = useCallback((run: HistoryView, id: string, page: Transcript) => {
    const previous = run.page;
    run.page = page;
    const bytes = cache.viewed.retain(id, page);
    cache.prefetched.forget(id);
    setCurrent({ key: run.key, history: { ...run.metadata, ...page } });
    if (previous?.turns !== page.turns || previous?.relayedInputs !== page.relayedInputs ||
      previous?.nextCursor !== page.nextCursor || previous?.sync?.revision !== page.sync?.revision) {
      void saveBrowserHistory(historyScope, id, page, bytes);
    }
  }, [cache, historyScope]);

  const prefetch = useCallback(async (chat: ChatThread) => {
    const previous = cached(chat.id);
    const patch = await method<ChatHistoryPage | null>("codexm.prefetchHistory", [{
      thread_id: chat.id, history_basis: transcriptBasis(previous),
    }]).catch(() => null);
    if (!patch || scope.current !== cache) return false;
    const run = view.current;
    if (cached(chat.id) !== previous || (run?.metadata.thread.id === chat.id && run.page)) return true;
    const page = updateTranscript(previous, { ...patch, thread: chat, queue: [], pending: [],
      relayedInputs: previous?.relayedInputs,
      sync: patch.sync && { ...patch.sync, relayDigest: previous?.sync?.relayDigest },
    });
    if (!page) return false;
    if (run?.metadata.thread.id === chat.id) publish(run, chat.id, page);
    else cache.prefetched.retain(chat.id, page);
    return true;
  }, [cached, cache, publish]);

  const refresh = useCallback(async () => {
    const run = view.current;
    if (!run || run.key !== key || run.refreshing || run.checkingCache || !connectionAvailable()) return;
    run.refreshing = true;
    try {
      const read = (page?: Transcript) => call<ChatHistoryUpdate>("web.history", {
        thread_id: thread, account, history_basis: transcriptBasis(page),
      });
      let update = await read(run.page);
      if (view.current !== run) return;
      let page = updateTranscript(run.page, update);
      if (!page) {
        update = await read();
        if (view.current !== run) return;
        page = updateTranscript(run.page, update);
      }
      if (!page) throw new Error("변경된 채팅 이력을 불러오지 못했습니다.");
      const { turns: _changes, nextCursor: _cursor, sync: _sync, relayedInputs: _relay, ...metadata } = update;
      run.metadata = { ...metadata, queue: update.queue ?? [], pending: update.pending ?? [] };
      publish(run, thread, page);
      lastRead.current = Date.now();
      setError("");
    } catch (reason) {
      if (view.current === run && connectionAvailable()) {
        if ((reason as { error?: string }).error === "chat_not_found") {
          run.page = undefined;
          run.navigation++;
          setOlderPage(undefined);
          cache.viewed.forget(thread);
          cache.prefetched.forget(thread);
          void forgetBrowserHistory(historyScope, thread);
          setCurrent(undefined);
        }
        setError((reason as Error).message);
      }
    } finally {
      run.refreshing = false;
      if (run.dirty && view.current === run) {
        run.dirty = false;
        void refresh();
      }
    }
  }, [key, thread, account, cache, historyScope, publish]);

  // A mutation may finish while an earlier read is still in flight. Follow it
  // with one fresh read, even if several notifications arrive together.
  const invalidate = useCallback(() => {
    const run = view.current;
    if (run?.key !== key) return;
    if (run.refreshing) run.dirty = true;
    else void refresh();
  }, [key, refresh]);

  useEffect(() => {
    setCurrent(undefined);
    setError("");
    setLoadingOlder(false);
    setOlderRevision(0);
    setOlderPage(undefined);
    if (!ready) { cache.viewed.clear(); cache.prefetched.clear(); }
    if (!key || !selected.current) return;
    const run: HistoryView = {
      key, page: cached(thread), metadata: { thread: selected.current, queue: [], pending: [] },
      checkingCache: false, refreshing: false, older: false, navigation: 0,
    };
    view.current = run;
    if (run.page) {
      publish(run, thread, run.page);
      void refresh();
    } else {
      run.checkingCache = true;
      void (async () => {
        try {
          const local = await readBrowserHistory(historyScope, thread);
          if (view.current !== run) return;
          if (local && !run.page) publish(run, thread, local);
          if (!run.page && connectionAvailable()) {
            const page = await cachedPage(thread);
            if (view.current === run && page && !run.page) publish(run, thread, page);
          }
        } finally {
          run.checkingCache = false;
          if (view.current === run) void refresh();
        }
      })();
    }
    return () => { view.current = null; };
  }, [ready, key, thread, cache, cached, historyScope, publish, refresh]);

  useEffect(() => {
    if (!key || !online) return;
    let stop: (() => void) | undefined;
    const changed = () => { if (!document.hidden) invalidate(); };
    const updateAppearance = ({ colors, legacy }: Partial<MemberAppearance>) => setAppearance(previous => {
      const saved = previous?.key === appearanceKey ? previous.value : emptyMemberAppearance;
      return { key: appearanceKey, value: { colors: colors ?? saved.colors, legacy: legacy ?? saved.legacy } };
    });
    const visible = () => {
      if (document.hidden) { stop?.(); stop = undefined; return; }
      stop ??= watchChatHistory(thread, changed, updateAppearance);
      invalidate();
    };
    visible();
    // Queue/approval state can change outside Mongo, and some new or active
    // threads have no stable revision. Reconcile only the visible selected chat.
    const timer = setInterval(() => {
      if (document.hidden) return;
      const run = view.current;
      const metadata = run?.metadata;
      const active = !run?.page?.sync?.revision || metadata?.queue.length || metadata?.pending.length ||
        metadata?.delivery?.state === "ready" || run.page.turns.at(-1)?.status === "inProgress";
      if (active || Date.now() - (lastRead.current ?? 0) >= 10_000) void refresh();
    }, 2500);
    document.addEventListener("visibilitychange", visible);
    return () => { stop?.(); clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [key, appearanceKey, online, thread, refresh, invalidate]);

  const showLatestPage = useCallback(() => {
    if (view.current) { view.current.navigation++; view.current.older = false; }
    setOlderPage(undefined);
    setLoadingOlder(false);
  }, []);

  const browsePage = useCallback(async (newer: boolean) => {
    const run = view.current;
    if (!run || run.key !== key || !run.page || run.older || !connectionAvailable()) return false;
    if (newer && (!past || past.cursors.length < 2 || run.page.nextCursor === past.cursors.at(-1))) {
      showLatestPage();
      return true;
    }
    const cursor = newer ? past?.cursors.at(-2) : (past?.page ?? run.page).nextCursor;
    if (!cursor) return false;
    const navigation = ++run.navigation;
    run.older = true;
    setLoadingOlder(true);
    try {
      const { turns, nextCursor } = await cachedPage(thread, cursor) ??
        await call<ChatHistoryPage>("web.history", { thread_id: thread, account, cursor });
      if (view.current !== run || run.navigation !== navigation ||
          (!past && run.page?.nextCursor !== cursor)) return false;
      if (nextCursor === cursor) throw new Error("이전 대화 페이지를 확인할 수 없습니다.");
      const page = { turns: turns ?? [], nextCursor };
      const cursors = newer ? past!.cursors.slice(0, -1) : [...(past?.cursors ?? run.page.olderCursors ?? []), cursor];
      if (!past) {
        const combined = { ...run.page, turns: mergeTurns(run.page.turns, page.turns, true), nextCursor, olderCursors: cursors };
        if (fitsHistoryWindow(combined)) {
          publish(run, thread, combined);
          setOlderRevision(n => n + 1);
          return true;
        }
      }
      // Keep only cursor breadcrumbs for the middle pages. The composer and
      // live status continue to follow the head while reading an older page.
      setOlderPage({ key, page, cursors });
      setError("");
      return true;
    } catch (reason) {
      if (view.current === run && run.navigation === navigation && connectionAvailable()) setError((reason as Error).message);
      return false;
    } finally {
      if (view.current === run && run.navigation === navigation) {
        run.older = false;
        setLoadingOlder(false);
      }
    }
  }, [key, thread, account, past, publish, showLatestPage]);

  function forget(id: string) {
    cache.viewed.forget(id);
    cache.prefetched.forget(id);
    void forgetBrowserHistory(historyScope, id);
    if (view.current?.metadata.thread.id === id) view.current = null;
  }
  const warm = key ? cached(thread) : undefined;
  const history = key && current?.key === key ? current.history : warm && chat ? { ...warm, thread: chat, queue: [], pending: [] } : undefined;
  return { history, appearance: appearance?.key === appearanceKey ? appearance.value : emptyMemberAppearance,
    error, loading: !!key && !history && !error, loadingOlder, olderRevision, refresh: invalidate,
    loadOlder: () => browsePage(false), newer: () => browsePage(true), past, showLatestPage, forget, prefetch };
}
