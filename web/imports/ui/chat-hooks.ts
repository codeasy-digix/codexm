import { EJSON } from "meteor/ejson";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call, connectionAvailable, method, watchChatHistory } from "../../client/data";
import { emptyMemberAppearance, mergeTurns, workingActivity, type ChatActivitySnapshot, type ChatHistory, type ChatHistoryPage, type ChatHistoryUpdate, type Catalog, type CatalogSection, type ChatModel, type ChatThread, type MemberAppearance } from "../contracts/web";
import { forgetBrowserHistory, readBrowserHistory, saveBrowserHistory } from "./browser-history";
import { AccountReads } from "./account-reads";
import { fitsHistoryWindow, RecentHistory, transcriptBasis, updateTranscript, type Transcript } from "./recent-history";

export function useChatActivity(enabled: boolean, thread: string, account: string, accountReady: boolean) {
  const [observation, setObservation] = useState<{ thread: string; account: string; snapshot: ChatActivitySnapshot }>();
  const sampledAt = useRef(0);
  useEffect(() => {
    if (!enabled) {
      setObservation(undefined);
      return;
    }
    if (thread && !accountReady) return;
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
        sampledAt.current = Date.now();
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
  }, [enabled, thread, account, accountReady]);
  const selected = enabled && observation?.thread === thread && observation.account === account ? observation.snapshot : undefined;
  return {
    threads: enabled ? observation?.snapshot.threads : undefined,
    writersKnown: enabled && !!observation?.snapshot.writersKnown,
    // A recent sidebar sample already covers idle chats. Only the selected
    // thread's own observation can supply live content and input controls.
    checking: enabled && !!thread && !selected && Date.now() - sampledAt.current > 2_000,
    turn: selected?.turn,
    accountTurn: selected?.accountTurn ? selected.turn : undefined,
    pending: selected?.pending,
    prediction: selected?.prediction,
    contextUsage: selected?.contextUsage,
  };
}

export function useChatModels(enabled: boolean, account: string, generation?: number, identity = account, thread = "") {
  const cache = useMemo(() => new AccountReads<ChatModel[]>(120_000), []);
  const [result, setResult] = useState<{ identity: string; generation?: number; models: ChatModel[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    if (!cache.peek(identity, generation)) setResult(undefined);
    void cache.read(identity, generation, () => call<ChatModel[]>("web.models", { account })).then(models => {
      if (active) setResult({ identity, generation, models });
    }).catch(error => {
      if (active) setResult({ identity, generation, models: [], error: (error as Error).message });
    });
    return () => { active = false; };
  }, [cache, enabled, account, identity, thread, generation, attempt]);
  const current = result?.identity === identity && result.generation === generation ? result : undefined;
  const models = cache.peek(identity, generation) ?? current?.models;
  return {
    models: models ?? [],
    error: current?.error,
    loading: enabled && !models,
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
      const page = await call<Catalog>("web.catalog", { search, title_only: true, project_id: project, section, cursor });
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
  const lastCapture = useRef(0);
  useEffect(() => {
    if (!online) { lastCapture.current = 0; return; }
    if (Date.now() - lastCapture.current < 12_000) return;
    lastCapture.current = Date.now();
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
  return method<ChatHistoryPage | null>("codexm.cachedHistory", [{ thread_id: thread, cursor, preview: !cursor }]).catch(() => null);
}

type HistoryView = {
  key: string; account?: string; live?: boolean; page?: Transcript; metadata: ChatHistoryUpdate;
  checkingCache: boolean; refreshing: boolean; older: boolean; dirty?: boolean; missing?: boolean;
  navigation: number; onAccount?: () => void;
};
type OlderPage = { key: string; page: ChatHistoryPage; cursors: string[] };

export function useChatHistory(ready: boolean, chat: ChatThread | null, account: string, online: boolean,
  principal: string, historyScope: string, accountReady: boolean, readingEarlier: (id: string) => boolean) {
  const thread = chat?.id ?? "";
  // A transcript belongs to the web principal and chat. Only the live
  // metadata and native requests depend on the selected execution account.
  const key = ready && thread ? `${principal}:${historyScope}:${thread}` : "";
  // Speculative pages cannot evict the conversations and older pages the
  // user has already read. Both stores are scoped to the logged-in web user.
  const cache = useMemo(() => ({ viewed: new RecentHistory(4, 4 * 1024 * 1024), prefetched: new RecentHistory(4, 1024 * 1024) }),
    [principal, historyScope]);
  const scope = useRef(cache);
  scope.current = cache;
  const [current, setCurrent] = useState<{ key: string; account?: string; history: ChatHistory }>();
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
    setCurrent({ key: run.key, account: run.live ? run.account : undefined, history: { ...run.metadata, ...page } });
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
    if (cached(chat.id) !== previous || (run?.metadata.thread.id === chat.id && (run.page || run.missing))) return true;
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
    if (!run || run.key !== key || !run.account || run.refreshing || run.checkingCache || !connectionAvailable()) return;
    run.refreshing = true;
    try {
      const read = (page?: Transcript) => call<ChatHistoryUpdate>("web.history", {
        thread_id: thread, account: run.account, history_basis: transcriptBasis(page),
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
      // When a new turn pushes the combined history over its memory limit,
      // keep the one window being read as an older page. An empty cursor
      // trail keeps the viewport anchor and leads directly back to live data.
      const previous = run.page;
      if (previous && readingEarlier(thread) && page.nextCursor &&
          previous.turns.findIndex(turn => turn.id === page.turns[0]?.id) > 0) {
        setOlderPage(current => current ?? { key, page: previous, cursors: [] });
      }
      const { turns: _changes, nextCursor: _cursor, sync: _sync, relayedInputs: _relay, ...metadata } = update;
      run.missing = false;
      run.live = true;
      run.metadata = { ...metadata, queue: update.queue ?? [], pending: update.pending ?? [] };
      publish(run, thread, page);
      lastRead.current = Date.now();
      setError("");
    } catch (reason) {
      if (view.current === run && connectionAvailable()) {
        if ((reason as { error?: string }).error === "chat_not_found") {
          run.missing = true;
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
  }, [key, thread, cache, historyScope, publish, readingEarlier]);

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
      cache.viewed.retain(thread, run.page);
      cache.prefetched.forget(thread);
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (!run.page) {
      // Do not race a saved local page with a second download. A local miss
      // immediately starts the Mongo preview, independently of account reads.
      run.checkingCache = true;
      const release = () => {
        if (view.current !== run || !run.checkingCache) return;
        run.checkingCache = false;
        clearTimeout(deadline);
        void refresh();
      };
      const preview = (page?: Transcript | null) => {
        if (view.current !== run || run.missing) return;
        if (page && !run.page) publish(run, thread, page);
        release();
      };
      // A stalled storage transaction must not block live controls indefinitely.
      deadline = setTimeout(release, 1500);
      void readBrowserHistory(historyScope, thread).then(local => {
        if (view.current !== run || run.missing) return;
        if (local || run.page || !connectionAvailable()) return preview(local);
        if (!run.checkingCache) return;
        clearTimeout(deadline);
        deadline = setTimeout(release, 250);
        void cachedPage(thread).then(preview);
      });
    }
    return () => {
      clearTimeout(deadline);
      view.current?.onAccount?.();
      view.current = null;
    };
  }, [ready, key, thread, cache, cached, historyScope, publish, refresh]);

  useEffect(() => {
    if (!key || !online) return;
    let stop: (() => void) | undefined;
    const changed = () => { if (!document.hidden) invalidate(); };
    const updateAppearance = ({ colors, legacy }: Partial<MemberAppearance>) => setAppearance(previous => {
      const saved = previous?.key === key ? previous.value : emptyMemberAppearance;
      return { key, value: { colors: colors ?? saved.colors, legacy: legacy ?? saved.legacy } };
    });
    const visible = () => {
      if (document.hidden) { stop?.(); stop = undefined; return; }
      stop ??= watchChatHistory(thread, changed, updateAppearance);
      void refresh();
    };
    if (!document.hidden) stop = watchChatHistory(thread, changed, updateAppearance);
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
  }, [key, online, thread, refresh, invalidate]);

  useEffect(() => {
    const run = view.current;
    if (!run || !online || !accountReady || !selected.current) return;
    if (run.account && run.account !== account) {
      // A late reply for the previous account cannot replace this view.
      view.current = { ...run, account, live: false, checkingCache: false, refreshing: false, dirty: false, older: false,
        metadata: { thread: selected.current, queue: [], pending: [] } };
      setLoadingOlder(false);
      setError("");
    } else {
      run.account = account;
      run.onAccount?.();
    }
    if (!document.hidden) void refresh();
  }, [key, account, accountReady, online, refresh]);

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
      // The preview can be read and paged before the account subscription
      // arrives. Only a native cache miss needs the confirmed login.
      const saved = await cachedPage(thread, cursor);
      if (view.current !== run || run.navigation !== navigation) return false;
      if (!saved && !run.account) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 12_000);
          run.onAccount = () => { clearTimeout(timer); resolve(); };
        });
        run.onAccount = undefined;
        if (view.current !== run || run.navigation !== navigation) return false;
        if (!run.account) throw new Error("계정 확인 후 이전 메시지를 다시 불러와 주세요.");
      }
      const { turns, nextCursor } = saved ??
        await call<ChatHistoryPage>("web.history", { thread_id: thread, account: run.account, cursor });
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
  }, [key, thread, past, publish, showLatestPage]);

  function forget(id: string) {
    cache.viewed.forget(id);
    cache.prefetched.forget(id);
    void forgetBrowserHistory(historyScope, id);
    if (view.current?.metadata.thread.id === id) view.current = null;
  }
  const warm = key ? cached(thread) : undefined;
  const history = key && current?.key === key && (!current.account || current.account === account) ? current.history :
    warm && chat ? { ...warm, thread: chat, queue: [], pending: [] } : undefined;
  return { history, appearance: appearance?.key === key ? appearance.value : emptyMemberAppearance,
    syncing: !!history && online && !error && (current?.key !== key || current.account !== account),
    error, loading: !!key && !history && !error, loadingOlder, olderRevision, refresh: invalidate,
    loadOlder: () => browsePage(false), newer: () => browsePage(true), past, showLatestPage, forget, prefetch };
}
