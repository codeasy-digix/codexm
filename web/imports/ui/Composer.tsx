import React, { useEffect, useRef, useState } from "react";
import { call, mutationUnconfirmed } from "../../client/data";
import { uploadChatFile } from "../../client/uploads";
import { maxChatUploads, maxChatUploadBytes } from "../contracts/uploads";
import { ChatQueue, type SubmissionOutcome } from "./ChatQueue";
import { Modal } from "./Modal";
import { PromptEditor } from "./PromptEditor";
import { readPromptDraft, settlePromptDraft, settleStoredPrompt, writePromptDraft, type PromptDraft } from "./prompt-draft";
import {
  composerAction, effortLabel, queueModifierForPlatform, resolveTurnSelection,
  type ChatCommand, type ChatHistory, type ChatModel, type ChatThread, type LiveTurn, type TurnSelection,
} from "../contracts/web";

type Props = {
  admin: boolean;
  assigned?: boolean;
  memberSkills?: boolean;
  principal: string;
  historyScope: string;
  chat: ChatThread;
  online: boolean;
  account: string;
  accountAvailable: boolean;
  webOnly: boolean;
  pendingAccountChange?: boolean;
  switchAccount: boolean;
  suggestion?: string;
  history?: ChatHistory;
  liveTurn?: Pick<LiveTurn, "id" | "status">;
  observedTurn?: string;
  models: ChatModel[];
  modelsLoading: boolean;
  modelsFailed: boolean;
  selection: TurnSelection;
  onCommand: (command: ChatCommand) => void;
  onQueueChanged: () => void;
  onSent: (id?: string) => void;
};

type SendMode = "immediate" | "relay" | "queue";
type Handoff = { mode: "relay" | "immediate"; turn?: string };

function sendParameters(thread: string, account: string, draft: PromptDraft, mode: SendMode, switchAccount: boolean) {
  const params: Record<string, unknown> = { thread_id: thread, account, text: draft.text, mode,
    skills: draft.skills.map(skill => skill.id), goal: draft.goal, plan: !!draft.plan, switch_account: mode !== "relay" && switchAccount };
  if (draft.uploads?.length) params.uploads = draft.uploads.map(file => file.id);
  return params;
}

type SendReceipt = { status: "pending" | "unknown" | "needs_proof" | "not_sent" | "accepted" | "relay";
  thread_id?: string; relay_id?: string; handoff?: string };
const sendResponseWait = 15_000;

export function Composer({ admin, assigned, memberSkills, principal, historyScope, chat, online, account, accountAvailable, webOnly, history, liveTurn, observedTurn, models,
  modelsLoading, modelsFailed, selection, onCommand, onQueueChanged, onSent, pendingAccountChange, switchAccount, suggestion }: Props) {
  const queueModifier = queueModifierForPlatform(navigator.platform);
  const queueShortcut = queueModifier === "Meta" ? "⌘Enter" : "Ctrl+Enter";
  const enterInsertsNewline = navigator.platform === "iPhone" || /\biPhone\b/.test(navigator.userAgent);
  const draftKey = admin ? chat.id : principal + "." + chat.id;
  const [draft, setDraft] = useState(() => readPromptDraft(draftKey));
  const draftRef = useRef(draft);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function save(next: PromptDraft) {
    draftRef.current = next;
    writePromptDraft(draftKey, next);
    if (mounted.current) setDraft(next);
  }
  const [action, setAction] = useState<SendMode | "resume" | "stop" | "upload">();
  const [continued, setContinued] = useState<{ previous: string; turnId?: string }>();
  const busy = action !== undefined;
  const [error, setError] = useState("");
  const [settingsBlocked, setSettingsBlocked] = useState(false);
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const [handoff, setHandoff] = useState<Handoff>();
  const relayKey = `codexm.guiRelay.${chat.id}`;
  const [relayID, setRelayID] = useState(() => sessionStorage.getItem(relayKey) || "");
  const [relayHandoff, setRelayHandoff] = useState(() => sessionStorage.getItem(`${relayKey}.handoff`) || "");
  const relayText = useRef(relayID ? draft.text : "");
  const relayOperation = useRef(relayID ? draft.pending : undefined);
  const refresh = useRef(onSent);
  refresh.current = onSent;
  const external = history?.thread.externalOwner;
  const delivery = history?.delivery;
  const guiOwned = admin && external && (delivery?.gui || delivery?.state === "relay");
  const canRelayHere = guiOwned && delivery?.state === "relay";
  const canTransfer = admin && !!history?.guiHandoffAvailable;
  const canRelay = admin && (canRelayHere || !guiOwned && canTransfer);
  const canDirect = !guiOwned && (!external || switchAccount || delivery?.state === "idle" || delivery?.state === "ready");
  const enterMode = guiOwned && !switchAccount ? "relay" : "immediate";
  const plainMessage = !draft.goal && !draft.plan && draft.skills.length === 0;
  const relayingDraft = !!relayID && draft.text === relayText.current;
  const uncertain = !!draft.pending && !busy && !relayingDraft;
  const [receiptCheck, setReceiptCheck] = useState<{ id: string; checking: boolean }>();
  const checkingReceipt = uncertain && (receiptCheck?.id !== draft.pending || receiptCheck?.checking);
  const lastSavedTurn = history?.turns.at(-1);
  const starting = continued?.previous === lastSavedTurn?.id ? continued : undefined;
  const startingTurn = starting?.turnId && starting.turnId !== liveTurn?.id ? starting.turnId : undefined;
  const active = external ? delivery?.state === "ready" || delivery?.state === "waiting" || (guiOwned && !!delivery?.turnId)
    : !!startingTurn || (liveTurn ? liveTurn.status === "inProgress" : history?.thread.status.type === "active");
  const turn = external ? observedTurn || delivery?.turnId : active
    ? startingTurn ?? liveTurn?.id ?? history?.turns.slice().reverse().find(t => t.status === "inProgress")?.id : undefined;
  const draining = !!history?.loginDraining;
  const queue = history?.queue || [];
  const goal = history?.goal;
  const canResumeGoal = goal?.status === "paused";
  const stopped = history?.stoppedTurn === undefined
    ? history?.queueOnlyPaused ? undefined : history?.queuePause ? { token: history.queuePause, id: undefined } : undefined
    : history.stoppedTurn;
  const stoppedTurn = stopped?.token && (!stopped.id || stopped.id === lastSavedTurn?.id) && !active && !external && !starting &&
    (!goal || goal.status === "complete" || canResumeGoal) &&
    lastSavedTurn?.status === "interrupted" ? lastSavedTurn.id : undefined;
  const hasInput = !!draft.text.trim() || !!draft.uploads?.length;
  const runToContinue = !!stoppedTurn && !hasInput && plainMessage;
  const { selectedModel, effort, fast, modelFallback, effortFallback, fastFallback } = resolveTurnSelection(chat, models, selection);
  const hasOverride = !!(selection.model || selection.effort);
  const settingsError = !selectedModel && (hasOverride || selection.fast || switchAccount)
    ? modelsLoading ? "선택한 계정의 모델 목록을 불러오는 중입니다." :
      modelsFailed ? "모델 목록을 불러오지 못했습니다. 상단에서 다시 시도해 주세요." : "선택한 계정에 사용할 수 있는 모델이 없습니다."
    : "";
  const turnSettings = selectedModel ? {
    ...(selectedModel.fast || fastFallback ? { service_tier: fast ? "fast" : "default" } : {}),
    ...(hasOverride || modelFallback || effortFallback ? { model: selectedModel.model, effort } : {}),
  } : {};
  const adjusted = [modelFallback && (selectedModel?.displayName || selectedModel?.model),
    effortFallback && (effort ? effortLabel(effort) : "모델 기본 effort"), fastFallback && "Fast Off"].filter(Boolean);
  const actionDisabled = busy || !online || uncertain;
  const sendDisabled = actionDisabled || !hasInput;
  const uploadDisabled = busy || !online || !!draft.pending;

  async function addUploads(files: File[]) {
    if (!files.length || uploadDisabled || inFlight.current) return;
    const remaining = maxChatUploads - (draftRef.current.uploads?.length ?? 0);
    if (files.length > remaining || files.some(file => file.size > maxChatUploadBytes)) {
      setError("한 입력에 파일을 5개까지 첨부할 수 있으며, 파일당 최대 크기는 20 MB입니다.");
      return;
    }
    inFlight.current = true;
    setAction("upload");
    setError("");
    setNotice("");
    try {
      for (const file of files) {
        const upload = await uploadChatFile(chat.id, file);
        const latest = draftRef.current;
        save({ ...latest, uploads: [...(latest.uploads ?? []), upload] });
      }
    } catch (error) {
      setError((error as Error).message);
    } finally {
      inFlight.current = false;
      setAction(undefined);
    }
  }

  function settle(operation: string, accepted: boolean) {
    settleStoredPrompt(draftKey, operation, accepted);
    if (draftRef.current.pending !== operation) return;
    const next = settlePromptDraft(draftRef.current, accepted);
    draftRef.current = next;
    if (mounted.current) setDraft(next);
  }

  const recoverySettings = useRef({ account, principal, turnSettings });
  recoverySettings.current = { account, principal, turnSettings };
  useEffect(() => {
    const operation = draft.pending;
    if (!operation || !online || busy || relayID) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    const submitted = draftRef.current;
    const canCloseMissing = !!historyScope && submitted.pendingScope === historyScope;
    let delay = 1500;
    async function check(operation: string) {
      // First give the original request time to enter the bridge, e.g. when a
      // different tab opens the chat before the original callback arrives.
      const closeMissing = canCloseMissing && Date.now() - started >= 3000;
      const params = { thread_id: chat.id, request_id: operation, ...(closeMissing ? { recovery_scope: historyScope } : {}) };
      let receipt: SendReceipt | undefined;
      try {
        receipt = await call<SendReceipt>("web.sendStatus", params);
        if (closed || draftRef.current.pending !== operation) return;
        if (receipt.status === "needs_proof" && !submitted.pendingEdited) {
          const { account, principal, turnSettings } = recoverySettings.current;
          const old = sendParameters(chat.id, account, submitted, "immediate", false);
          const variants = Object.keys(turnSettings).length ? [turnSettings, {}] : [{}];
          for (const settings of variants) {
            const prior_input = { ...old, ...settings, web_principal: principal };
            receipt = await call<SendReceipt>("web.sendStatus", { ...params, prior_input });
            if (closed || draftRef.current.pending !== operation) return;
            if (receipt.status !== "unknown" && receipt.status !== "needs_proof") break;
          }
        }
      } catch { /* A reconnect can make the receipt available on the next read. */ }
      if (closed || draftRef.current.pending !== operation) return;
      if (receipt?.status === "accepted") {
        settle(operation, true);
        setError("");
        setNotice("이전 입력이 접수된 것을 확인했습니다.");
        refresh.current(receipt.thread_id);
      } else if (receipt?.status === "not_sent") {
        settle(operation, false);
        setError("");
        setNotice("이전 입력이 전송되지 않아 초안을 복구했습니다. 그대로 다시 보낼 수 있습니다.");
      } else if (receipt?.status === "relay" && receipt.relay_id) {
        relayText.current = draftRef.current.text;
        relayOperation.current = operation;
        sessionStorage.setItem(relayKey, receipt.relay_id);
        if (receipt.handoff) sessionStorage.setItem(`${relayKey}.handoff`, receipt.handoff);
        setRelayHandoff(receipt.handoff || "");
        setRelayID(receipt.relay_id);
      } else {
        const again = Date.now() - started < 125_000;
        setReceiptCheck({ id: operation, checking: again && (receipt?.status === "pending" || canCloseMissing && !closeMissing) });
        if (again) {
          timer = setTimeout(() => void check(operation), delay);
          delay = Math.min(delay * 2, 15000);
        }
      }
    }
    void check(operation);
    return () => { closed = true; clearTimeout(timer); };
  }, [draft.pending, online, busy, chat.id, relayID, relayKey, draftKey, historyScope]);

  useEffect(() => {
    if (!relayID || !online) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      let status = "unknown";
      let detail = "";
      try {
        const result = await call<{ status: string; detail?: string }>("web.guiRelayStatus", { thread_id: chat.id, request_id: relayID });
        status = result.status;
        detail = result.detail || "";
      } catch { /* Retain the original input if the delivery result cannot be verified. */ }
      if (closed) return;
      if (status === "pending") {
        timer = setTimeout(() => void check(), 1500);
        return;
      }
      sessionStorage.removeItem(relayKey);
      sessionStorage.removeItem(`${relayKey}.handoff`);
      setRelayID("");
      setRelayHandoff("");
      const operation = relayOperation.current;
      if (status === "accepted") {
        if (operation) settle(operation, true);
        setNotice(relayHandoff === "web" ? "CodexM에서 채팅을 이어서 실행했습니다." : "GUI 채팅에 전달했습니다.");
        refresh.current();
      } else if (status === "expired") {
        if (operation) settle(operation, false);
        setError("중계 시간이 만료됐습니다. 입력은 작성창에 남아 있습니다.");
      } else if (status === "rejected") {
        if (operation) settle(operation, false);
        setError(detail || "인계할 채팅의 상태가 바뀌었습니다. 입력은 작성창에 남아 있습니다.");
      } else {
        setError(detail || "전달 결과를 확인하지 못했습니다. 채팅과 대기큐를 확인해 주세요.");
      }
    }
    void check();
    return () => { closed = true; clearTimeout(timer); };
  }, [chat.id, relayID, relayKey, relayHandoff, online]);

  async function send(mode: SendMode, recalled?: PromptDraft, transfer?: Handoff): Promise<SubmissionOutcome> {
    const sent = recalled ?? draftRef.current;
    if (!online || (!sent.text.trim() && !sent.uploads?.length) || inFlight.current || uncertain) return "rejected";
    if (relayID && (mode !== "queue" || sent.text === relayText.current)) return "rejected";
    if (!recalled && sent.text.trim().toLowerCase() === "/exit") {
      if (mode !== "queue") {
        save({ ...sent, text: "" });
        onCommand("exit");
      } else setError("채팅을 종료하려면 /exit를 보내세요.");
      return "rejected";
    }
    if (mode === "relay" && (!(transfer ? canTransfer : canRelayHere) || !plainMessage)) {
      setError(!canRelay ? "이 채팅의 GUI 중계를 사용할 수 없습니다." : "GUI 중계로 보낼 일반 메시지를 입력해 주세요.");
      return "rejected";
    }
    if (mode === "immediate" && !(transfer ? canTransfer : canDirect)) {
      setError(guiOwned && canTransfer ? "CodexM으로 인계하려면 즉시 실행 버튼을 눌러 주세요." :
        guiOwned ? "GUI 중계를 선택하거나 큐에 추가해 주세요." : "이 채팅을 열어 둔 CLI에 바로 전달할 수 없습니다.");
      return "rejected";
    }
    if (!accountAvailable) {
      setError("선택한 계정을 사용할 수 없습니다. 헤더에서 다른 계정을 골라 주세요.");
      return "rejected";
    }
    const parameters = sendParameters(chat.id, account, sent, mode, switchAccount);
    if (transfer) {
      parameters.gui_handoff = true;
      if (transfer.turn) parameters.turn_id = transfer.turn;
    }
    const usesSettings = mode !== "relay" && (!external || switchAccount || transfer) && (mode === "immediate" || webOnly);
    if (usesSettings) {
      if (settingsError) {
        // An existing turn can accept input under its own settings. Bind
        // this request so it cannot become a new turn with a fallback.
        if (!turn || mode !== "immediate" || switchAccount || transfer || sent.goal || sent.plan) {
          setError("");
          setSettingsBlocked(true);
          return "rejected";
        }
        parameters.turn_id = turn;
      } else Object.assign(parameters, turnSettings);
    }
    inFlight.current = true;
    setAction(mode);
    setError("");
    setSettingsBlocked(false);
    setNotice("");
    const operation = crypto.randomUUID();
    if (!recalled) save({ ...sent, pending: operation, pendingScope: historyScope, pendingEdited: undefined });
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const submission = call<{ mode: "start" | "steer" | "queue" | "relay" | "goal"; relay_id?: string; account?: string;
        thread_id?: string; goal_activation_unconfirmed?: boolean; handoffError?: string; gui?: boolean;
        continuationStarted?: boolean; plan?: boolean; handoff?: "gui" | "web"; queue_paused?: boolean;
        goal_history_unconfirmed?: boolean }>("web.send", parameters, operation);
      // Even without a DDP callback, reconcile the existing request by ID.
      // The timer changes the UI state, while the original submission may finish.
      const result = recalled ? await submission : await Promise.race([submission, new Promise<never>((_, reject) => {
        responseTimer = setTimeout(() => reject(Object.assign(new Error("전송 응답이 지연되었습니다."), {
          code: "outcome_unknown",
        })), sendResponseWait);
      })]);
      if (result.mode === "relay" && result.relay_id) {
        relayText.current = sent.text;
        relayOperation.current = operation;
        sessionStorage.setItem(relayKey, result.relay_id);
        if (result.handoff) sessionStorage.setItem(`${relayKey}.handoff`, result.handoff);
        setRelayHandoff(result.handoff || "");
        setRelayID(result.relay_id);
        return "accepted";
      }
      if (!recalled) settle(operation, true);
      if (result.plan) {
        setNotice(result.queue_paused ? "계획을 큐에 추가했습니다. 전체 대기열이 일시정지돼 있습니다." :
          result.handoffError || "다음 턴을 계획 모드로 시작하도록 요청했습니다.");
      } else if (mode === "queue") {
        const label = result.account === "default" ? "기본 계정" : result.account;
        const queuedNotice = result.gui ? "GUI에서 실행할 입력을 큐에 추가했습니다." :
          label ? `${label} 계정의 입력을 큐에 추가했습니다.` : "큐에 추가했습니다.";
        setNotice(result.queue_paused ? queuedNotice + " 전체 대기열이 일시정지돼 있습니다." :
          result.handoffError ? queuedNotice + " " + result.handoffError :
          result.continuationStarted ? queuedNotice + " 이전 작업을 먼저 이어갑니다." :
          hasOverride && !usesSettings ? queuedNotice + " 이 입력은 채팅의 실행 설정으로 처리됩니다." : queuedNotice);
      } else if (result.mode === "goal") {
        setNotice(result.goal_history_unconfirmed ? "목표를 시작했습니다. 대화에 입력을 기록하지 못했습니다." : "채팅 목표를 시작했습니다.");
      } else if (result.goal_activation_unconfirmed) {
        setNotice("입력을 전송했습니다. 상단에서 목표 상태를 확인해 주세요.");
      } else {
        setNotice(result.mode === "steer" ? "현재 작업에 전달했습니다." : "작업을 시작했습니다.");
      }
      if (mounted.current) onSent(result.thread_id);
      return "accepted";
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      if (mutationUnconfirmed(e)) {
        return "unknown";
      }
      if (!recalled) settle(operation, false);
      return "rejected";
    } finally {
      clearTimeout(responseTimer);
      inFlight.current = false;
      setAction(undefined);
    }
  }

  function chooseDelivery(mode: "relay" | "immediate") {
    if (mode === "immediate" && runToContinue) {
      void resumeStopped();
      return;
    }
    const transfer = mode === "relay" ? !guiOwned : guiOwned;
    if (transfer && draftRef.current.text.trim().toLowerCase() !== "/exit") {
      setHandoff({ mode, turn: observedTurn || turn });
    } else {
      void send(mode);
    }
  }

  async function resumeStopped() {
    if (!stoppedTurn || actionDisabled || relayID || inFlight.current) return;
    if (!accountAvailable) {
      setError("선택한 계정을 사용할 수 없습니다. 헤더에서 다른 계정을 골라 주세요.");
      return;
    }
    if (settingsError && !canResumeGoal) {
      setError("");
      setSettingsBlocked(true);
      return;
    }
    inFlight.current = true;
    setAction("resume");
    setError("");
    setSettingsBlocked(false);
    setNotice("");
    try {
      const result = await call<{ mode?: string; turn_id?: string }>("web.resume", {
        thread_id: chat.id, turn_id: stoppedTurn, account, queue_pause: stopped?.token, ...turnSettings,
      }, crypto.randomUUID());
      if (!result.turn_id && result.mode !== "goal") throw new Error("재개 결과를 확인할 수 없습니다.");
      setContinued({ previous: stoppedTurn, turnId: result.turn_id });
      const resumed = result.mode === "goal" ? "중지한 목표를 이어갑니다." : "중단한 작업을 이어갑니다.";
      setNotice(history?.queuePause ? resumed + " 전체 대기열은 일시정지 상태입니다." : resumed);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      inFlight.current = false;
      setAction(undefined);
      if (mounted.current) onSent();
    }
  }

  async function stop() {
    if (!online || !turn || inFlight.current) return;
    inFlight.current = true;
    setAction("stop");
    setError("");
    setNotice("");
    try {
      const result = await call<{ interrupted: boolean; queue_pause?: string }>("web.interrupt", {
        thread_id: chat.id, account: history?.executionAccount || account, turn_id: turn,
      }, crypto.randomUUID());
      if (result.interrupted) setNotice(result.queue_pause ? "현재 작업과 대기열을 중지했습니다." : "현재 작업을 중지했습니다.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      inFlight.current = false;
      setAction(undefined);
      if (mounted.current) onSent();
    }
  }

  return <div className="composer-wrap">
    <ChatQueue thread={chat.id} allowQueueToggle={!assigned} draftKey={draftKey} account={account} items={queue} pause={history?.queuePause} queueOnlyPaused={history?.queueOnlyPaused}
      busy={busy || !online} sendDisabled={uncertain} canChangeAccount={admin && accountAvailable}
      onChanged={onQueueChanged} onRequeue={input => send("queue", input)} />
    {guiOwned && <p className="owner-note">{canRelayHere
      ? (switchAccount ? "GUI 중계는 데스크톱 계정으로 전달합니다. 선택한 계정은 큐에 추가할 때 사용합니다." : "GUI 중계는 데스크톱의 계정과 모델로 전달합니다.")
      : "데스크톱이 이 채팅을 열고 있습니다. 큐에 입력을 추가할 수 있습니다."}</p>}
    {external && !guiOwned && <p className="owner-note">{switchAccount && history?.webOnly
      ? "전송 시 이 채팅의 실행을 선택한 계정으로 인계합니다."
      : delivery?.state === "unavailable" ? "현재 CLI의 실행 연결을 확인할 수 없습니다."
      : "즉시 실행은 이 채팅을 열어 둔 CLI의 계정을 사용합니다."}</p>}
    {pendingAccountChange && <p className="owner-note">{active && !draft.plan ? "즉시 실행은 현재 작업을 중단하고 새 요청을 시작합니다. 큐에 추가하면 새 계정에서 현재 작업을 먼저 이어갑니다." : "다음 입력부터 선택한 계정으로 전환합니다."}</p>}
    {draining && <p className="owner-note" role="status">기존 작업과 대기 입력이 끝나면 변경된 웹 계정이 자동 적용됩니다.</p>}
    {!guiOwned && (!external || switchAccount) && adjusted.length > 0 &&
      <p className="owner-note" role="status">다음 CodexM 작업에 {adjusted.join(" · ")} 설정을 적용합니다.</p>}
    {settingsBlocked && settingsError && <p role={modelsLoading ? "status" : "alert"}
      className={modelsLoading ? "owner-note" : "inline-error"}>{settingsError}</p>}
    {error && <p role="alert" className="inline-error">{error}</p>}
    {checkingReceipt ? <p role="status" className="owner-note">이전 입력의 접수 여부를 확인하고 있습니다…</p> :
      uncertain && <p className="inline-error">이전 입력의 접수 여부를 확인하지 못했습니다. 대화와 큐를 확인해 주세요. <button type="button"
        className="text-button" onClick={() => { setError(""); settle(draft.pending!, false); }}>초안 전송 잠금 해제</button></p>}
    <div className="composer">
      {draft.uploads?.length ? <ul className="composer-uploads" aria-label="첨부한 파일">
        {draft.uploads.map(file => <li key={file.id}>
          <span title={file.name}>{file.name}</span>
          <button type="button" aria-label={`${file.name} 첨부 취소`} disabled={uploadDisabled} onClick={() => {
            const latest = draftRef.current;
            save({ ...latest, uploads: latest.uploads?.filter(upload => upload.id !== file.id) });
          }}>×</button>
        </li>)}
      </ul> : null}
      <input type="file" multiple hidden ref={uploadInput} aria-label="첨부할 파일" onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        void addUploads(files);
      }} />
      <PromptEditor assigned={assigned} admin={admin} memberSkills={memberSkills} thread={chat.id} account={account} draft={draft} disabled={busy}
        onChange={next => {
          const { pending, pendingScope } = draftRef.current;
          if (!inFlight.current) save({ ...next, pending, pendingScope, pendingEdited: !!pending });
        }}
        suggestion={active || relayID || uncertain ? undefined : suggestion}
        onCommand={onCommand} enterInsertsNewline={enterInsertsNewline}
        placeholder={active ? "현재 작업에 개입하거나 다음 요청을 큐에 추가하세요" :
          runToContinue ? "즉시 실행을 누르면 중단한 작업을 이어갑니다" : "Codex에게 요청하세요"}
        onKeyDown={event => {
          const mode = composerAction(event.nativeEvent, queueModifier);
          if (mode) {
            event.preventDefault();
            if (!event.repeat) void send(mode === "queue" ? mode : enterMode);
          }
        }} />
      <div className="composer-bottom">
        <small>{!enterInsertsNewline && (enterMode === "relay" ? canRelayHere : canDirect) &&
          (enterMode === "relay" ? "Enter GUI 중계 · " : "Enter 즉시 실행 · ")}{queueShortcut} 큐 · {enterInsertsNewline ? "Enter" : "Shift+Enter"} 줄바꿈</small>
        <div className="composer-actions">
          <button type="button" disabled={uploadDisabled} aria-busy={action === "upload"}
            title="최대 5개, 파일당 20 MB" onClick={() => uploadInput.current?.click()}>
            {action === "upload" ? "첨부 중…" : "파일 첨부"}
          </button>
          {active && !external && <button className="stop-button" onClick={() => void stop()} disabled={busy || !online} aria-label="현재 턴 중지">■</button>}
          <button aria-keyshortcuts={`${queueModifier}+Enter`} title={queueShortcut} aria-busy={action === "queue"}
            onClick={() => void send("queue")} disabled={sendDisabled || relayingDraft}>
            {action === "queue" ? "큐에 추가 중…" : "큐에 추가"}
          </button>
          {admin && <button className={guiOwned && canRelayHere ? "primary" : undefined} aria-busy={action === "relay" || (!!relayID && relayHandoff !== "web")}
            aria-keyshortcuts={!enterInsertsNewline && enterMode === "relay" && canRelayHere ? "Enter" : undefined}
            onClick={() => chooseDelivery("relay")} disabled={sendDisabled || !!relayID || !canRelay || !plainMessage}>
            {action === "relay" || (relayID && relayHandoff !== "web") ? "중계 중…" : "GUI 중계"}
          </button>}
          <button className={canDirect ? "primary" : undefined} aria-busy={action === "immediate" || action === "resume" || relayHandoff === "web"}
            aria-keyshortcuts={!enterInsertsNewline && canDirect && hasInput ? "Enter" : undefined}
            title={runToContinue ? "중단한 작업 이어가기" : undefined}
            onClick={() => chooseDelivery("immediate")}
            disabled={actionDisabled || (!hasInput && !runToContinue) || !!relayID || !(canDirect || guiOwned && canTransfer)}>
            {action === "resume" ? "재개 중…" : action === "immediate" || relayHandoff === "web" ? "전달 중…" : "즉시 실행"}
          </button>
        </div>
      </div>
    </div>
    {(relayID || notice) && <p role="status" className="delivery-notice">{relayID ?
      (relayHandoff === "web" ? "CodexM으로 채팅을 인계하고 있습니다…" : "GUI 채팅에 전달하고 있습니다…") : notice}</p>}
    {handoff && <Modal title={handoff.mode === "relay" ? "데스크톱으로 채팅 인계" : "CodexM으로 채팅 인계"} onClose={() => setHandoff(undefined)}>
      {handoff.turn && <p>이 채팅의 현재 작업을 중단한 뒤 작성한 메시지를 보냅니다.</p>}
      <p>같은 채팅에서 이어갑니다. 대기큐의 내용과 순서를 보존합니다.</p>
      <div className="button-row">
        <button type="button" autoFocus onClick={() => setHandoff(undefined)}>취소</button>
        <button type="button" className="primary" onClick={() => {
          setHandoff(undefined);
          void send(handoff.mode, undefined, handoff);
        }}>인계하고 실행</button>
      </div>
    </Modal>}
  </div>;
}
