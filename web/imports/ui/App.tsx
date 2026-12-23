import React, { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { authenticate, call, exchange, login, reconnect, useAccess, useStateData } from "../../client/data";
import { isNotificationEntry, notificationRouteEvent } from "../../client/notification-route";
import { chatIdFromPath, chatPath, chatTitle, inheritTurnSelection, mergeLiveTurn, queueModifierForPlatform, resolveTurnSelection, type Catalog, type ChatActivity, type ChatCommand, type ChatThread } from "../contracts/web";
import { emptyChatSettings, type ChatSettings, type ChatSettingsPatch } from "../contracts/chat-settings";
import { AccountLimits, usageCache } from "./AccountLimits";
import { ChatActivityLabel } from "./ChatActivity";
import { downloadConversation } from "./MessageExports";
import { useRecentSearch } from "./recent-search";
import { ChatMessages } from "./ChatMessages";
import { ChatCommandDialog } from "./ChatCommandDialog";
import { ChatFiles, useChatFiles } from "./ChatFiles";
import { ChatRequest } from "./ChatRequest";
import { Composer } from "./Composer";
import { GUIQuitDialog } from "./GUIQuitDialog";
import { HeaderPicker } from "./HeaderPicker";
import { HostUsage } from "./HostUsage";
import { Modal } from "./Modal";
import { TurnSettings } from "./TurnSettings";
import { readChatShortcuts } from "./chat-shortcuts";
import { useCatalog, useChatActivity, useChatHistory, useChatModels } from "./chat-hooks";
import { useChatSettings } from "./chat-settings";
import { useChatViewport, type SavedView } from "./chat-viewport";
import { useHistoryPrefetch } from "./history-prefetch";
import { forgetLastChat, readLastChat, rememberLastChat } from "./last-chat";
import { useMobileSidebarSwipe } from "./sidebar-swipe";
import { SidebarChat } from "./SidebarChat";
import { WorkspaceSettings } from "./WorkspaceSettings";
import { FolderPicker } from "./FolderPicker";
import { GoalIndicator } from "./GoalIndicator";
import { useTheme } from "./theme";
import type { TerminalLocation } from "./TerminalPanel";
import "./styles/native.css";
import "./styles/workspace.css";

type Dialog = {kind:"new"|"project"|"settings"|"gui-quit"}|{kind:"move"|"archive"|"delete"|"files";chat:ChatThread}
  | {kind:"command"; command:ChatCommand | "fork"; chat:ChatThread; account:string};
type Section = "chats"|"pinned"|"archived";
type DockedTerminal = { location: TerminalLocation; visible: boolean };
const TerminalPanel = lazy(() => import("./TerminalPanel"));

export function App() {
  const access=useAccess(),data=useStateData();
  const [theme, setTheme] = useTheme();
  const [pinPending, setPinPending] = useState<string[]>([]);
  const assigned = access.assignedThread;
  const ready = access.status === "authenticated";
  const [section,setSection]=useState<Section>("chats"),[project,setProject]=useState("");
  const [path, setPath] = useState(() => location.pathname);
  const [opened,setOpened]=useState<ChatThread|null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [openAttempt, setOpenAttempt] = useState(0);
  const restoringChat = useRef("");
  const threadId = chatIdFromPath(path);
  const selected = ready && opened?.id === threadId ? opened : null;
  const [query,setQuery]=useState(""),[sidebar,setSidebar]=useState(false);
  const [desktop, setDesktop] = useState(() => matchMedia("(min-width: 980px)").matches);
  const [desktopSidebar, setDesktopSidebar] = useState(true);
  const sidebarOpen = desktop ? desktopSidebar : sidebar;
  const [terminals, setTerminals] = useState(() => new Map<string, DockedTerminal>());
  const terminal = terminals.get(threadId);
  const canOpenTerminal = !!terminal || access.online && (!threadId || !!selected);
  const terminalButton = useRef<HTMLButtonElement>(null);
  const platformModifier = queueModifierForPlatform(navigator.platform);
  const terminalShortcut = platformModifier === "Meta" ? "⌘J" : "Ctrl+J";
  const sidebarShortcut = platformModifier === "Meta" ? "⌘B" : "Ctrl+B";
  const terminalEnabled = data.terminalAvailable === true;
  const searchInput = useRef<HTMLInputElement>(null);
  const chatList = useRef<HTMLDivElement>(null);
  const [shortcuts, setShortcuts] = useState(readChatShortcuts);
  const [dialog,setDialog]=useState<Dialog|null>(null),[menu,setMenu]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [formName,setFormName]=useState(""),[formPath,setFormPath]=useState(""),[formProject,setFormProject]=useState(""),[formBusy,setFormBusy]=useState(false);
  const [formAccount,setFormAccount]=useState("default");
  const catalogState=useCatalog(ready,query,project,section,threadId,access.online);
  const {catalog}=catalogState;
  const [searchRevision, setSearchRevision] = useState(0);
  const search = !!query.trim() && !assigned;
  const recent = useRecentSearch(ready && access.online && search, query, project, section, searchRevision);
  const matches = recent.current;
  const [exporting, setExporting] = useState(false);
  const download = useRef<AbortController | null>(null);
  useEffect(() => () => download.current?.abort(), [access.principal]);
  const accounts: Catalog["accounts"] = catalog?.accounts || data.snapshot?.accounts || [];
  const defaultAccount = catalog?.defaultAccount || accounts.find(candidate => candidate.default)?.name;
  const defaultLabel = defaultAccount ? `${defaultAccount} (기본)` : "기본 계정";
  const defaults: ChatSettings = data.chatDefaults ?? emptyChatSettings;
  const defaultsLoaded = data.chatDefaults !== undefined;
  const preferences = useChatSettings(access.principal, threadId, defaults, access.online);
  const { settings, edit } = preferences;
  const settingsLoaded = defaultsLoaded && preferences.ready;
  const canEditSettings = access.online && settingsLoaded && !preferences.saving;
  const selection = {
    model: settings.model ?? inheritTurnSelection.model,
    effort: settings.effort ?? inheritTurnSelection.effort,
    fast: settings.fast ?? inheritTurnSelection.fast,
  };
  const chatAccount = selected?.account && accounts.some(candidate => candidate.name === selected.account) ? selected.account : "default";
  const account = access.admin ? settings.account || chatAccount : "default";
  const accountAvailable = account === "default" || accounts.some(candidate => candidate.name === account);
  const defaultAccountOption = accounts.find(candidate => candidate.name === defaultAccount)?.name ?? "default";
  const accountOptions = accounts.map(({ name }) => ({ value: name, text: name, isDefault: name === defaultAccountOption, disabled: false }));
  if (defaultAccountOption === "default") {
    accountOptions.push({ value: "default", text: defaultAccount || "기본 계정", isDefault: true, disabled: false });
  }
  if (!accountAvailable) accountOptions.push({ value: account, text: `${account} (선택 불가)`, isDefault: false, disabled: true });
  const readAccount = accountAvailable ? account : chatAccount;
  const accountKey = JSON.stringify([access.historyScope, account, account === "default" ? defaultAccount : null]);
  const limits = useMemo(usageCache, [access.historyScope]);
  const checkingSettings = access.online && !preferences.readError && (!settingsLoaded || !!threadId && !selected && !openError);
  const projects=[...(catalog?.projects||[]),...(catalog?.otherProjects||[])];
  const selectedProject = projects.find(p => p.id === project);
  const newChatReady = defaultsLoaded && !!catalog && (!project || !!selectedProject);
  // Enqueue the small status sample before live history and file discovery.
  const activity = useChatActivity(ready, selected?.id || "", readAccount, settingsLoaded);
  const viewed = useRef(new Map<string, SavedView>());
  const readingEarlier = useCallback((id: string) => viewed.current.get(id)?.bottom === false, []);
  const chatState = useChatHistory(ready, selected, readAccount, access.online, access.principal, access.historyScope, settingsLoaded, readingEarlier);
  const history=chatState.history?.thread.id===selected?.id?chatState.history:undefined;
  const displayTurns = chatState.past?.page.turns ?? history?.turns;
  const olderCursor = (chatState.past?.page ?? history)?.nextCursor;
  const fileState = useChatFiles(ready, access.online, selected?.id ?? "", displayTurns, dialog?.kind === "files" && dialog.chat.id === selected?.id);
  const pending = activity.pending ?? history?.pending ?? [];
  const blocking = pending.find(request => request.params.isBlocking !== false);
  const externalDelivery = history?.thread.externalOwner ? history.delivery : undefined;
  const externalState = externalDelivery?.state === "ready" ? "running" :
    externalDelivery?.state === "idle" || externalDelivery?.state === "waiting" ? externalDelivery.state : undefined;
  const openActivity: ChatActivity | undefined = blocking ? {
    source: "web", state: "waiting", turnId: String(blocking.params.turnId || ""),
  } : externalState ? { source: "external", state: externalState, turnId: externalDelivery?.turnId } :
    (selected && activity.threads?.[selected.id]) ||
    (history?.thread.externalOwner ? { source: "external", state: "unknown" } :
      history?.thread.status.type === "active" ? {
        source: "web", state: history.pending.length ? "waiting" : "running",
        turnId: history.turns.at(-1)?.id,
      } : undefined);
  const turns = useMemo(() => mergeLiveTurn(history?.turns ?? [], activity.turn), [history?.turns, activity.turn]);
  const liveTurnId = openActivity && openActivity.state !== "idle" && openActivity.state !== "unknown" ? openActivity.turnId : undefined;
  const latest = turns.at(-1);
  const suggestion = !liveTurnId && !blocking && !history?.thread.externalOwner &&
    latest?.status === "completed" && activity.prediction?.sourceTurnId === latest.id ? activity.prediction.text : undefined;
  const projectNames = new Map<string, number>();
  for (const p of projects) projectNames.set(p.name, (projectNames.get(p.name) ?? 0) + 1);
  const workspace = useRef<HTMLDivElement>(null);
  const { scroll, showLatest, toLatest, onScroll, loadOlder } = useChatViewport(
    viewed, selected, !!history, chatState.olderRevision, olderCursor ? chatState.loadOlder : undefined, chatState.past?.cursors.at(-1),
  );
  useMobileSidebarSwipe(workspace, ready && !desktop && !dialog && !menu, sidebar, setSidebar);
  const first=new Date().getHours()<12?"무엇부터 시작할까요?":"어떤 작업을 이어갈까요?";
  const executionAccount = history?.executionAccount;
  const pendingAccountChange = access.admin && !!executionAccount && executionAccount !== (account === "default" ? defaultAccount || account : account);
  const switchAccount = access.admin && !!selected && !!settings.account && (executionAccount
    ? pendingAccountChange : account !== chatAccount || !!history?.thread.externalOwner);
  const chat=selected&&history?{
    ...history.thread,
    name: history.thread.name || selected.name,
    preview: history.thread.preview || selected.preview,
    model: history.thread.model || selected.model,
    reasoningEffort: history.thread.reasoningEffort || selected.reasoningEffort,
  }:selected;
  const isArchived=history?.thread.archived??selected?.archived??false;
  const terminalProject = threadId ? selected?.projectId ?? history?.thread.projectId ?? "" : project;
  const modelState = useChatModels(ready && access.online && accountAvailable &&
    ((settingsLoaded && !!selected && !isArchived) || dialog?.kind === "settings"), account, history?.loginGeneration, accountKey, threadId);
  const displayChats = useMemo(() => catalog?.threads ?? [], [catalog?.threads]);
  useHistoryPrefetch(chatList, displayChats, threadId, sidebarOpen, ready && access.online && !search, access.principal, chatState.prefetch);

  // App mounts for each authenticated principal. Only its entry route can restore a chat.
  useLayoutEffect(() => {
    if (!access.principal || location.pathname !== "/" || isNotificationEntry()) return;
    const id = assigned || readLastChat(access.principal);
    if (!id) return;
    navigate(id, true);
    restoringChat.current = id;
  }, [access.principal, assigned]);
  useLayoutEffect(() => {
    const id = selected?.id;
    if (!id || !access.principal) return;
    const rememberVisibleChat = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        rememberLastChat(access.principal, id);
      }
    };
    rememberVisibleChat();
    window.addEventListener("focus", rememberVisibleChat);
    document.addEventListener("visibilitychange", rememberVisibleChat);
    return () => {
      window.removeEventListener("focus", rememberVisibleChat);
      document.removeEventListener("visibilitychange", rememberVisibleChat);
    };
  }, [selected?.id, access.principal]);

  useEffect(()=>{
    if (access.status === "anonymous") {
      setOpened(null);setOpenError(null);setDialog(null);setQuery("");setSidebar(false);
      setTerminals(new Map());
    }
    if (!ready) viewed.current.clear();
  },[access.status, ready]);
  useLayoutEffect(() => {
    const showAddress = () => {
      setPath(location.pathname);
      const previous = viewed.current.get(chatIdFromPath(location.pathname));
      setOpened(previous?.chat ?? null);
      setOpenError(null);
      setSidebar(false);
      setError("");
      setNotice("");
    };
    const onPopState = () => {
      restoringChat.current = "";
      showAddress();
    };
    const onNotification = (event: Event) => {
      const { changed } = (event as CustomEvent<{ changed: boolean }>).detail;
      const id = chatIdFromPath(location.pathname);
      restoringChat.current = "";
      if (id) {
        if (id === threadId) chatState.showLatestPage();
        toLatest(id);
      }
      if (changed || location.pathname !== path) onPopState();
      else if (id && openError) setOpenAttempt(attempt => attempt + 1);
      setSidebar(false);
      setDialog(null);
      setMenu(false);
    };
    if (location.pathname !== path) showAddress();
    window.addEventListener("popstate", onPopState);
    window.addEventListener(notificationRouteEvent, onNotification);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener(notificationRouteEvent, onNotification);
    };
  }, [openError, path, threadId, chatState.showLatestPage, toLatest, viewed]);
  useEffect(() => {
    if (!access.online || !threadId || selected) return;
    let current = true;
    setOpenError(null);
    const notFound = () => {
      if (restoringChat.current === threadId) {
        forgetLastChat(access.principal, threadId);
        navigate("", true);
      } else setOpenError("이 주소의 채팅을 찾을 수 없습니다.");
    };
    void call<ChatThread | null>("web.thread", { thread_id: threadId }).then(chat => {
      if (!current || location.pathname !== path) return;
      if (!chat) {
        notFound();
        return;
      }
      restoringChat.current = "";
      setOpened(chat);
      if (chat.archived) { setSection("archived"); setProject(""); }
    }).catch((reason: { error?: string }) => {
      if (!current || location.pathname !== path) return;
      if (reason?.error === "chat_not_found") notFound();
      else setOpenError("채팅을 불러오지 못했습니다.");
    });
    return () => { current = false; };
  }, [access.online, access.principal, path, threadId, selected, openAttempt]);
  useEffect(() => { setMenu(false); }, [selected?.id, account]);
  useEffect(()=>{const key=(e:KeyboardEvent)=>{if(e.key==="Escape"){setSidebar(false);setMenu(false);}};window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key);},[]);

  useEffect(() => {
    const layout = matchMedia("(min-width: 980px)");
    const change = () => { setDesktop(layout.matches); setSidebar(false); };
    layout.addEventListener("change", change);
    return () => layout.removeEventListener("change", change);
  }, []);

  function toggleSidebar() {
    if (desktop) setDesktopSidebar(open => !open);
    else setSidebar(open => !open);
  }

  function dismissTerminal(location: TerminalLocation, end: boolean, restoreFocus = true) {
    setTerminals(current => {
      const existing = current.get(location.thread);
      if (existing?.location !== location) return current;
      const next = new Map(current);
      if (end) next.delete(location.thread);
      else next.set(location.thread, { ...existing, visible: false });
      return next;
    });
    if (restoreFocus && terminal?.visible && terminal.location === location) terminalButton.current?.focus();
  }

  function toggleTerminal() {
    if (terminal?.visible) dismissTerminal(terminal.location, false);
    else if (canOpenTerminal) setTerminals(current => {
      const location = current.get(threadId)?.location ?? { thread: threadId, project: terminalProject };
      return new Map(current).set(threadId, { location, visible: true });
    });
  }

  useEffect(() => {
    if (!ready || dialog) return;
    const key = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("dialog")) return;
      const toggleTerm = terminalEnabled && event.code === "KeyJ";
      if ((!toggleTerm && event.code !== "KeyB") || event.altKey || event.shiftKey || event.isComposing || event.keyCode === 229 ||
          !(platformModifier === "Meta" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) (toggleTerm ? toggleTerminal : toggleSidebar)();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [ready, dialog, terminalEnabled, terminal, platformModifier, canOpenTerminal, threadId, terminalProject, desktop]);

  function navigate(id: string, replace = false) {
    restoringChat.current = "";
    const next = chatPath(id);
    if (location.pathname !== next) window.history[replace ? "replaceState" : "pushState"](null, "", next);
    setPath(next);
    setOpenError(null);
  }
  function choose(next:ChatThread) {
    navigate(next.id);
    setOpened(next);
    setSidebar(false);setError("");setNotice("");
  }
  function changeChatSettings(patch: ChatSettingsPatch) {
    if (!canEditSettings) return;
    if (!chat || (patch.account === undefined && !patch.model)) {
      void edit(threadId, patch);
      return;
    }
    // Preserve the values currently shown when switching to a different
    // account or model whose defaults or supported options may differ.
    const current = resolveTurnSelection(chat, modelState.models, selection);
    const next = { ...patch };
    if (!selection.effort && next.effort === undefined && current.inheritedEffort) next.effort = current.inheritedEffort;
    const inheritedModel = chat.model || current.chatModel?.model;
    if (patch.account !== undefined && !selection.model && inheritedModel) next.model = inheritedModel;
    void edit(threadId, next);
  }
  function filter(next:Section,id="") {setSection(next);setProject(id);}
  function openDialog(next:Dialog) {
    if (assigned && !(next.kind === "settings" || next.kind === "files" || next.kind === "command" && next.command === "status")) return;
    setError("");setMenu(false);setFormName("");
    const target=next.kind==="new"?selectedProject:undefined;
    if (next.kind === "new") setFormAccount(selected && defaults.account?.value ? defaults.account.value : account);
    setFormPath(target?.roots[0]?.path||catalog?.defaultCwd||"");
    setFormProject("chat"in next?next.chat.projectId||"":target?.id||"");setDialog(next);
  }
  async function mutate(method:string,params:Record<string,unknown>) {
    setError("");const result=await call(method,{account,...params},crypto.randomUUID());
    if (search) setSearchRevision(value => value + 1);
    void catalogState.refresh();return result;
  }
  async function submitDialog(e:React.FormEvent) {
    e.preventDefault();if(!dialog||formBusy)return;setFormBusy(true);setError("");
    try {
      if(dialog.kind==="new") {
        const result=await mutate("web.create",{cwd:formPath,project_id:formProject,account:formAccount});
        if (defaults.account?.value && defaults.account.value !== formAccount)
          void edit(result.thread.id, { account: formAccount });
        choose({ ...result.thread, projectId: formProject || "" });
      } else if(dialog.kind==="project") {
        const result=await mutate("web.projectCreate",{name:formName,cwd:formPath});filter("chats",result.project.id);setNotice("프로젝트를 추가했습니다.");
      } else if(dialog.kind==="move") {
        await mutate("web.move",{thread_id:dialog.chat.id,project_id:formProject,account:dialog.chat.account || "default"});
        setOpened(current => current?.id === dialog.chat.id ? { ...current, projectId: formProject } : current);
        setNotice("프로젝트를 옮겼습니다.");void chatState.refresh();
      } else if(dialog.kind==="archive") {
        await mutate("web.archive",{thread_id:dialog.chat.id,archived:!dialog.chat.archived,account:dialog.chat.account || "default"});
        if (!dialog.chat.archived) forgetLastChat(access.principal, dialog.chat.id);
        if (dialog.chat.id === selected?.id) { navigate("", true); setOpened(null); }
        setNotice(dialog.chat.archived?"보관을 해제했습니다.":"채팅을 보관했습니다.");
      } else if(dialog.kind==="delete") {
        await mutate("web.delete",{thread_id:dialog.chat.id});
        forgetLastChat(access.principal, dialog.chat.id);
        chatState.forget(dialog.chat.id);
        viewed.current.delete(dialog.chat.id);
        navigate("",true);setOpened(null);setNotice("채팅을 영구 삭제했습니다.");
      }
      setDialog(null);
    }catch(e){setError((e as Error).message);}finally{setFormBusy(false);}
  }
  async function pin(target: ChatThread) {
    if (pinPending.includes(target.id) || (target.pinned && section !== "pinned")) return;
    setPinPending(current => [...current, target.id]);
    try {
      await mutate("web.pin", { thread_id: target.id, pinned: !target.pinned, account: target.account || "default" });
      setNotice(target.pinned ? "채팅 고정을 해제했습니다." : "채팅을 고정했습니다.");
    } catch (reason) { setError((reason as Error).message); }
    finally { setPinPending(current => current.filter(id => id !== target.id)); }
  }
  async function exportChat(target: ChatThread) {
    if (download.current) return;
    const controller = new AbortController();
    download.current = controller;
    setExporting(true);
    setMenu(false);
    setError("");
    try { await downloadConversation(target.id, chatTitle(target), controller.signal); }
    catch { if (!controller.signal.aborted) setError("전체 대화를 내려받지 못했습니다. 잠시 후 다시 시도해 주세요."); }
    finally { download.current = null; setExporting(false); }
  }
  const renderChat = (chat: ChatThread) => <SidebarChat key={chat.id} chat={chat} selected={chat.id === threadId} pinnedTab={section === "pinned"}
          readOnlyActions={!!assigned} busy={pinPending.includes(chat.id)} known={activity.writersKnown}
          activity={chat.id === selected?.id ? openActivity : activity.threads?.[chat.id]}
          onOpen={() => chat.id === selected?.id ? setSidebar(false) : choose(chat)}
          onPin={() => void pin(chat)}
          onArchive={() => { setSidebar(false); openDialog({ kind: "archive", chat }); }}
          onCommand={command => { setSidebar(false); openDialog({ kind: "command", command, chat, account: chat.account || "default" }); }} />;
  const matchedChats = matches?.threads.filter(row => !displayChats.some(title => title.id === row.id)) ?? [];
  if (access.status === "anonymous") return <Login passwordMode={access.password} message={access.message} />;
  if (!ready) return <main className="login">
    <p role={access.status === "unavailable" ? "alert" : "status"}>{access.message || "로그인 상태를 확인하고 있습니다…"}</p>
    {access.status === "unavailable" && <button type="button" onClick={() => void authenticate()}>다시 확인</button>}
  </main>;
  return <div ref={workspace} className={`chat-app${!sidebarOpen ? " sidebar-collapsed" : ""}`}>
    {!desktop&&sidebar&&<button className="sidebar-backdrop" aria-label="메뉴 닫기" onClick={()=>setSidebar(false)}/>}
    <aside id="chat-sidebar" className={`sidebar ${sidebarOpen?"is-open":""}`} aria-label="탐색" inert={!sidebarOpen}>
      <div className="brand">
        <span className="brand-icon">C</span><strong>CodexM</strong>
        {catalog?.guiQuitAvailable && <button className="gui-quit-button" type="button" disabled={!access.online}
          onClick={() => { setSidebar(false); openDialog({ kind: "gui-quit" }); }}>GUI 종료</button>}
        <span>이 머신</span>
        <button className="mobile-close" aria-label="메뉴 닫기" onClick={()=>setSidebar(false)}>×</button>
      </div>
      {!assigned && <><button className="new-chat" aria-label="새 채팅" disabled={!newChatReady} onClick={()=>openDialog({kind:"new"})}><span aria-hidden="true">＋</span>새 채팅</button>
      <div className="sidebar-search">
        <input ref={searchInput} aria-label="채팅 검색" placeholder="채팅 검색" value={query} onChange={e=>setQuery(e.target.value)}/>
        {query && <button className="search-clear" type="button" aria-label="검색어 지우기" title="검색어 지우기"
          onClick={() => { setQuery(""); searchInput.current?.focus(); }}>×</button>}
      </div>
      <nav className="sections" aria-label="채팅 분류">
        <button aria-pressed={section==="chats"} onClick={()=>filter("chats")}><span aria-hidden="true">◷</span>전체 채팅</button>
        <button aria-label="고정" aria-pressed={section==="pinned"} onClick={()=>filter("pinned")}><span aria-hidden="true">◇</span>고정 <small>{catalog?.pinnedCount ?? 0}</small></button>
        <button aria-pressed={section==="archived"} onClick={()=>filter("archived")}><span aria-hidden="true">▤</span>보관함</button>
      </nav></>}
      {access.admin && section === "chats" && <div className="project-filter">
        <select aria-label="프로젝트 필터" value={project} disabled={!catalog} onChange={e => setProject(e.target.value)}>
          <option value="">전체 프로젝트</option>
          {projects.map(p => <option key={p.id} value={p.id}>
            {p.name}{(projectNames.get(p.name) ?? 0) > 1 && p.roots[0] ? ` · ${p.roots[0].path}` : ""}
            {catalog?.otherProjects?.some(other => other.id === p.id) ? " · GUI 목록 외" : ""}
          </option>)}
        </select>
        <button aria-label="프로젝트 추가" onClick={() => openDialog({kind:"project"})}>＋</button>
      </div>}
      <div className="list-heading"><span>{search ? "제목 일치" : section==="pinned"?"고정한 채팅":section==="archived"?"보관된 채팅":project?`${selectedProject?.name || "프로젝트"} 채팅`:"전체 채팅"}</span>{catalogState.loading&&<small>갱신 중</small>}</div>
      <div className="chat-list" aria-label="채팅 목록" ref={chatList}>{displayChats.map(renderChat)}
        {!search&&!displayChats.length&&catalog&&!catalogState.loading&&<p className="muted empty-list">표시할 채팅이 없습니다.</p>}
        {catalogState.error&&<p role="alert" className="inline-error">{catalogState.error}</p>}
        {(catalog?.previousCursor || catalog?.nextCursor) && <nav className="catalog-pages" aria-label="채팅 목록 페이지">
          {catalog.previousCursor && <button className="load-more" disabled={!access.online || catalogState.loading}
            onClick={() => catalogState.go(catalog.previousCursor!)}>이전 채팅 목록</button>}
          {catalog.nextCursor && <button className="load-more" disabled={!access.online || catalogState.loading}
            onClick={() => catalogState.go(catalog.nextCursor!)}>채팅 더 보기</button>}
        </nav>}
        {search && <section className="recent-search" aria-label="최근 대화 검색 결과">
          <div className="list-heading"><span>최근 대화 10건</span>
            <small role="status">{!access.online ? "오프라인" : !matches?.done ? "본문 검색 중…" : matchedChats.length + "개 채팅"}</small>
          </div>
          {matchedChats.slice(0, matches?.visible ?? 50).map(renderChat)}
          {matches && matchedChats.length > matches.visible &&
            <button type="button" className="load-more" onClick={recent.more}>본문 검색 결과 더 보기</button>}
          {matches?.failed || !!matches?.missed
            ? <p className="muted empty-list">{matches.failed ? "최근 대화를 검색하지 못했습니다." : matches.missed + "개 채팅의 본문을 확인하지 못했습니다."}
              <button type="button" onClick={() => setSearchRevision(value => value + 1)}>다시 검색</button></p>
            : matches?.done && !matchedChats.length && !catalogState.loading &&
              <p className="muted empty-list">{displayChats.length ? "추가 일치 항목이 없습니다." : "검색 결과가 없습니다."}</p>}
        </section>}
      </div>
      <div className="sidebar-footer"><button onClick={() => { setSidebar(false); openDialog({ kind: "settings" }); }}>설정</button></div>
    </aside>
    <main className="conversation" data-thread-id={selected?.id||""}>
      <header className="chat-header"><button className="menu-toggle" type="button"
        aria-label={desktop ? (sidebarOpen ? "채팅 목록 접기" : "채팅 목록 열기") : (sidebarOpen ? "메뉴 닫기" : "메뉴 열기")}
        aria-controls="chat-sidebar" aria-expanded={sidebarOpen} aria-keyshortcuts={`${platformModifier}+B`}
        title={`채팅 목록 · ${sidebarShortcut}`} onClick={toggleSidebar}>☰</button>
        {access.admin && <HostUsage online={access.online} />}
        <div className="chat-heading">
          <h1>{chat ? chatTitle(chat) : "새로운 작업"}</h1>
          {access.admin && <small>{chat?.cwd || "로컬 채팅 · 내 프로젝트"}</small>}
        </div>
        <div className={`chat-header-controls${chat && !isArchived ? " has-turn-settings" : ""}`}>
          {access.admin && <div className="account-header">
            <div className="account-actions-row">
              {checkingSettings ? <span className="account-limits usage-wait" aria-label="사용량 확인 중" role="status">
                <i className="part-spinner" aria-hidden="true" />사용량
              </span> : settingsLoaded && accountAvailable && (!threadId || selected) && <AccountLimits
                key={accountKey} cache={limits} identity={accountKey} generation={history?.loginGeneration}
                account={account} label={account === "default" ? defaultLabel : account} online={access.online} />}
              <HeaderPicker className="account-select" label="이번에 사용할 계정"
                loading={checkingSettings || preferences.saving} placeholder="계정"
                value={checkingSettings ? "" : account === "default" ? defaultAccountOption : account} options={accountOptions}
                disabled={!canEditSettings || !!threadId && !selected}
                onChange={value => changeChatSettings({ account: value })} />
            </div>
          </div>}
          {chat && !isArchived && <TurnSettings
            key={`${chat.id}:${account}`}
            chat={chat}
            models={checkingSettings ? [] : modelState.models}
            loading={modelState.loading || checkingSettings}
            disabled={!canEditSettings}
            modelError={modelState.error}
            retryModels={modelState.retry}
            selection={selection}
            onSelectionChange={changeChatSettings}
            shortcuts={shortcuts}
            shortcutsEnabled={!dialog && !sidebar && !menu}
            deferred={!!((!pendingAccountChange && (activity.accountTurn?.status === "inProgress" || history?.thread.status.type === "active")) || history?.thread.externalOwner)}
          />}
        </div>
        {terminalEnabled && <button type="button" ref={terminalButton} className="terminal-toggle" aria-label="터미널"
          aria-keyshortcuts={`${platformModifier}+J`} aria-expanded={!!terminal?.visible} title={`터미널 · ${terminalShortcut}`}
          disabled={!canOpenTerminal} onClick={toggleTerminal}><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" aria-hidden="true">
            <rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3m5 0h5"/>
          </svg></button>}
        {chat && <div className="chat-menu">
          <button aria-label="채팅 메뉴" aria-expanded={menu} onClick={() => setMenu(!menu)}>···</button>
          {menu && <div className="popover" role="menu">
            <button role="menuitem" onClick={() => openDialog({ kind: "files", chat })}>채팅 파일</button>
            <button role="menuitem" disabled={exporting || !access.online} onClick={() => void exportChat(chat)}>
              {exporting ? "전체 대화 준비 중…" : "전체 대화 MD 다운로드"}
            </button>
            {access.admin && <button role="menuitem" onClick={() => openDialog({ kind:"move", chat:{...chat} })}>프로젝트로 이동</button>}
            {!assigned && <button role="menuitem" className="danger" onClick={() => openDialog({ kind:"delete", chat:{...chat} })}>영구 삭제</button>}
          </div>}
        </div>}
      </header>
      {!access.online && <div className="banner connection-banner" role="status">
        {access.message || "서버 연결을 복구하는 중…"}
        <button className="text-button" type="button" onClick={reconnect}>다시 연결</button>
      </div>}
      {selected && access.online && (preferences.readError || preferences.saveError) && <div className="banner error-banner" role="alert">
        {preferences.readError || preferences.saveError}
        {preferences.readError && <button className="text-button" type="button" onClick={preferences.retry}>다시 불러오기</button>}
      </div>}
      {selected && history?.goal && <GoalIndicator key={"goal:" + selected.id} goal={history.goal}
        thread={selected.id} account={account} canControl={!!history.webOnly && !isArchived && settingsLoaded && !preferences.saving}
        online={access.online} switchAccount={switchAccount} onChanged={() => void chatState.refresh()} />}
      {exporting && <div role="status" className="banner notice-banner">전체 대화 MD 준비 중…<button type="button" onClick={() => download.current?.abort()}>취소</button></div>}
      {!dialog&&error&&<div role="alert" className="banner error-banner">{error}</div>}{notice&&<div role="status" className="banner notice-banner">{notice}<button aria-label="알림 닫기" onClick={()=>setNotice("")}>×</button></div>}
      <div className="message-pane">
        {chatState.syncing && !preferences.readError && <span className="history-syncing" role="status" aria-label="최신 대화 확인 중" title="최신 대화 확인 중">
          <i className="part-spinner" aria-hidden="true" />
        </span>}
        <div id="chat-transcript" className="message-scroll" ref={scroll} tabIndex={-1} aria-label="대화 내용" onScroll={e=>onScroll(e.currentTarget)}>
          {selected?<div className="message-inner">
            {chatState.past && <nav className="history-pages" aria-label="대화 이력 페이지">
              <button type="button" disabled={chatState.loadingOlder} onClick={() => void chatState.newer()}>더 최근 메시지</button>
              <button type="button" onClick={() => { chatState.showLatestPage(); toLatest(selected.id); }}>최신 대화 보기</button>
            </nav>}
            {olderCursor&&<button className="older-button" disabled={chatState.loadingOlder} onClick={()=>void loadOlder()}>{chatState.loadingOlder?<><i className="part-spinner" aria-hidden="true" /> 이전 메시지를 불러오는 중…</>:"이전 메시지 불러오기"}</button>}
            {chatState.loading&&<p className="loading-message" role="status"><i className="part-spinner" aria-hidden="true" /> 최근 대화를 불러오는 중…</p>}
            {chatState.error&&<p role="alert" className="inline-error">{chatState.error}</p>}
            {(!!displayTurns?.length || !!turns.length || !!history?.relayedInputs?.length) && <ChatMessages key={selected.id} thread={selected.id} title={chatTitle(selected)} turns={chatState.past?.page.turns ?? turns} account={account}
              external={history?.thread.externalOwner} liveTurnId={liveTurnId}
              relayedInputs={history?.relayedInputs} hasOlder={!!olderCursor} pastPage={!!chatState.past} cwd={selected.cwd} files={fileState.files} refs={fileState.refs}
              appearance={chatState.appearance} admin={access.admin}/>}
            {history&&!turns.length&&!history.relayedInputs?.length&&<div className="empty-conversation"><h2>{isArchived?"보관된 대화입니다":"표시할 메시지가 없습니다"}</h2><p>{isArchived?"현재 Codex 원본에서 조회되는 메시지가 없습니다.":"요청을 입력하면 이 대화에서 작업을 이어갑니다."}</p></div>}
          </div>:path !== "/" ? <div className="message-inner">
            {(openError || !threadId)
              ? <div className="empty-conversation" role="alert">
                <p>{openError || "채팅 주소가 올바르지 않습니다."}</p>
                {!!threadId && <button className="text-button" type="button" onClick={() => setOpenAttempt(attempt => attempt + 1)}>다시 불러오기</button>}
                <a href="/" onClick={event => {event.preventDefault();navigate("",true);}}>전체 채팅</a>
              </div>
              : <p className="loading-message" role="status"><i className="part-spinner" aria-hidden="true" /> 채팅을 불러오는 중…</p>}
          </div>:assigned ? <p role="status">지정된 채팅을 여는 중…</p> : <div className="welcome"><span className="welcome-mark">C</span><p className="eyebrow">CODEXM · LOCAL WORKSPACE</p><h2>{first}</h2><p>최근 채팅을 이어가거나,<br/>프로젝트에서 새 작업을 시작하세요.</p><button className="primary" disabled={!newChatReady} onClick={()=>openDialog({kind:"new"})}>＋ 새 채팅 시작</button></div>}
        </div>
        {selected && (showLatest || !!chatState.past) && <button type="button" className="chat-to-latest" aria-label="맨 아래로" title="맨 아래로"
          aria-controls="chat-transcript" onClick={() => {
            if (chatState.past) chatState.showLatestPage();
            toLatest(selected.id);
            scroll.current?.focus({ preventScroll: true });
          }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v15m-6-6 6 6 6-6" /></svg>
        </button>}
      </div>
      {chat && !isArchived && <ChatActivityLabel activity={openActivity} checking={activity.checking} known={activity.writersKnown && !activity.checking} lastTurn={turns.at(-1)} footer />}
      {selected && pending.length > 0 && <div className="pending-requests" aria-live="polite">
        {pending.map(request => <ChatRequest key={request.request_id} request={request} thread={selected.id}
          onDone={() => void chatState.refresh()} />)}
      </div>}
      {selected && openActivity?.source === "external" && openActivity.state === "waiting" && !pending.length &&
        <p className="external-request-note" role="status">이 채팅을 열어 둔 Codex 앱이나 CLI에서 응답해 주세요.</p>}
      {chat&&!isArchived&&<Composer principal={access.principal || ""}
        historyScope={access.historyScope}
        key={chat.id}
        assigned={!!assigned} admin={access.admin}
        chat={chat}
        online={canEditSettings}
        account={account}
        accountAvailable={accountAvailable}
        webOnly={data.webOnly === true || history?.webOnly === true}
        history={history}
        liveTurn={history?.webOnly ? activity.turn : activity.accountTurn}
        observedTurn={liveTurnId}
        pendingAccountChange={pendingAccountChange}
        switchAccount={switchAccount}
        suggestion={suggestion}
        models={modelState.models}
        modelsLoading={modelState.loading}
        modelsFailed={!!modelState.error}
        selection={selection}
        onCommand={command => openDialog({ kind: "command", chat, command, account })}
        onQueueChanged={() => void chatState.refresh()}
        onSent={id => {
          // The viewport follows new messages only while the reader is at the bottom.
          // A send acknowledgement must not change the current page or reading position.
          if (id && id !== chat.id) {
            navigate(id, true);
          } else {
            void chatState.refresh();
          }
          void catalogState.refresh();
        }}
      />}
      {selected&&isArchived&&!assigned&&<div className="archived-note">보관된 채팅입니다.<button onClick={()=>openDialog({kind:"archive",chat:{...chat!,archived:true}})}>보관 해제</button></div>}
      {Array.from(terminals.values(), ({ location, visible }) => {
        const show = visible && location.thread === threadId;
        return <Suspense key={location.thread} fallback={show ? <p className="terminal-loading" role="status">터미널을 여는 중…</p> : null}>
          <TerminalPanel visible={show} location={location} onHide={() => dismissTerminal(location, false)}
            onEnd={restoreFocus => dismissTerminal(location, true, restoreFocus)} />
        </Suspense>;
      })}
    </main>
    {dialog?.kind === "command" ? (dialog.chat.id === selected?.id || dialog.command === "rename" || dialog.command === "fork") && <ChatCommandDialog
      key={`${dialog.command}:${dialog.chat.id}`} command={dialog.command} chat={dialog.chat} account={dialog.account} history={history} online={access.online}
      activity={openActivity} known={activity.writersKnown} usage={activity.contextUsage} onClose={() => setDialog(null)}
      onDone={(message, name, fork) => {
        if (fork) { filter("chats"); setQuery(""); choose(fork); }
        if (name) setOpened(current => current?.id === dialog.chat.id ? { ...current, name } : current);
        if (dialog.command === "exit") {
          navigate("", true);
          setOpened(null);
        } else void chatState.refresh();
        setDialog(null); setNotice(message);
        void catalogState.refresh();
      }} />
      : dialog?.kind === "files" ? dialog.chat.id === selected?.id && <ChatFiles
      key={dialog.chat.id} thread={dialog.chat.id} files={fileState.files} loading={fileState.loading}
      error={fileState.error} onRegistered={access.admin ? fileState.registered : undefined} onClose={() => setDialog(null)} />
      : dialog?.kind === "gui-quit" ? <GUIQuitDialog onClose={() => setDialog(null)} onStopped={() => {
      setDialog(null);
      setNotice("Codex GUI를 종료했습니다. 채팅과 계정을 선택해 작업을 이어갈 수 있습니다.");
      void chatState.refresh();
      void catalogState.refresh();
    }} /> : dialog?.kind === "settings" ? <WorkspaceSettings assigned={!!assigned} admin={access.admin} theme={theme} onTheme={setTheme}
      thread={selected?.id} accounts={accounts} onClose={() => setDialog(null)}
      chatDefaults={{ values: defaults, available: access.online && defaultsLoaded, error: data.chatDefaultsError, defaultLabel }}
      shortcuts={{
        bindings: shortcuts, models: modelState.models, modelsLoading: modelState.loading,
        modelError: modelState.error, retryModels: modelState.retry, onSave: setShortcuts,
      }} /> : dialog && <Modal title={dialog.kind === "new" ? "새 채팅" : dialog.kind === "project" ? "프로젝트 추가" :
      dialog.kind === "move" ? "프로젝트로 이동" : dialog.kind === "archive" ? (dialog.chat.archived ? "보관 해제" : "채팅 보관") : "채팅 영구 삭제"}
      onClose={() => { if (!formBusy) setDialog(null); }}>
      <form className="dialog-form" onSubmit={e=>void submitDialog(e)}>
        {"chat"in dialog&&<p className="dialog-chat-title">{chatTitle(dialog.chat)}</p>}
        {access.admin&&(dialog.kind==="new"||dialog.kind==="move")&&<label>프로젝트<select aria-label="프로젝트" value={formProject} onChange={e=>{setFormProject(e.target.value);const chosen=projects.find(p=>p.id===e.target.value);if(chosen?.roots[0])setFormPath(chosen.roots[0].path);}}><option value="">프로젝트 없음</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
        {access.admin&&dialog.kind==="new"&&<label>채팅을 시작할 계정<select value={formAccount} onChange={e=>setFormAccount(e.target.value)}>
          <option value="default">{defaultLabel}</option>
          {formAccount !== "default" && !accounts.some(candidate => candidate.name === formAccount) &&
            <option value={formAccount}>{formAccount} (선택 불가)</option>}
          {accounts.map(candidate=><option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
        </select></label>}
        {dialog.kind==="project"&&<label>프로젝트 이름<input value={formName} onChange={e=>setFormName(e.target.value)} placeholder="폴더 이름 사용" maxLength={200}/></label>}
        {access.admin&&(dialog.kind==="new"||dialog.kind==="project") && <FolderPicker value={formPath} onChange={setFormPath} />}
        {dialog.kind==="move"&&<p className="muted">채팅의 프로젝트 소속을 변경합니다. 작업 폴더와 파일을 옮기지는 않습니다.</p>}
        {dialog.kind==="archive"&&<p>{dialog.chat.archived?"채팅을 일반 목록으로 복원합니다.":"진행 중인 작업과 하위 채팅이 중단될 수 있습니다. 채팅을 보관할까요?"}</p>}
        {dialog.kind==="delete"&&<p className="danger">이 채팅과 하위 대화를 영구 삭제합니다. 되돌릴 수 없습니다.</p>}
        {error&&<p role="alert" className="inline-error">{error}</p>}
        <div className="button-row"><button type="button" onClick={()=>setDialog(null)} disabled={formBusy}>취소</button><button className={dialog.kind==="delete"?"danger-button":"primary"} type="submit" disabled={formBusy}>{formBusy?"처리 중…":dialog.kind==="delete"?"영구 삭제":dialog.kind==="new"?"채팅 만들기":dialog.kind==="project"?"프로젝트 추가":"적용"}</button></div>
      </form>
    </Modal>}
  </div>;
}

function Login({ passwordMode, message }: { passwordMode: boolean; message: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const secretInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Chrome uses macOS Secure Input while a password field has focus.
    const releaseFocus = () => secretInput.current?.blur();
    const releaseWhenHidden = () => { if (document.hidden) releaseFocus(); };
    window.addEventListener("blur", releaseFocus);
    document.addEventListener("visibilitychange", releaseWhenHidden);
    return () => {
      window.removeEventListener("blur", releaseFocus);
      document.removeEventListener("visibilitychange", releaseWhenHidden);
    };
  }, []);

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    secretInput.current?.blur();
    setBusy(true);
    setError("");
    void (passwordMode ? login(username, password) : exchange(token))
      .catch(error => setError(error.message))
      .finally(() => setBusy(false));
  }

  return <main className="login">
    <div className="brand-icon">C</div><p className="eyebrow">CODEXM</p>
    <h1>내 작업에 연결하세요</h1><p>이 머신의 채팅과 프로젝트를<br/>브라우저에서 이어갑니다.</p>
    <form onSubmit={submit}>
      {passwordMode ? <>
        <label>아이디<input autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required /></label>
        <label>비밀번호<input ref={secretInput} type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required /></label>
      </> : <label>로컬 접속 코드<input ref={secretInput} type="password" value={token} onChange={e => setToken(e.target.value)} required /></label>}
      <button className="primary" disabled={busy}>{busy ? "연결 중…" : passwordMode ? "로그인" : "연결"}</button>
    </form>
    {(error || message) && <p role="alert">{error || message}</p>}
  </main>;
}
