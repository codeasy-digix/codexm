import React, { useId, useRef, useState } from "react";
import { call, mutationUnconfirmed, queueDraftKeyPrefix } from "../../client/data";
import { chatUploads } from "../contracts/uploads";
import type { QueuedInput } from "../contracts/web";
import type { PromptDraft } from "./prompt-draft";
import { inputText } from "./ChatMessages";

export type SubmissionOutcome = "accepted" | "rejected" | "unknown";
type RecalledDraft = PromptDraft & { kind: "recalled"; checkHistory: boolean; unconfirmed: boolean };
type QueueDraft = RecalledDraft | { kind: "editing"; id: string; original: string; text: string };
type QueueChange = { type: "edit"; text: string } | { type: "delete" | "pause" | "resume" | "reassign" };

function editableText(item: QueuedInput) {
  const [part] = item.input;
  if (item.input.length === 1 && part.type === "text" &&
      typeof part.text === "string" && !part.text_elements?.length) return part.text;
}

function readRecalledDraft(key: string): RecalledDraft | undefined {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) || "null");
    if (typeof stored?.text === "string") {
      return { kind: "recalled", text: stored.text, skills: stored.skills ?? [], goal: stored.goal === true, plan: stored.plan === true,
        uploads: chatUploads(stored.uploads),
        checkHistory: stored.checkHistory === true, unconfirmed: stored.unconfirmed === true };
    }
  } catch { /* Storage may be disabled. The current editor still works. */ }
}

function QueuePauseIcon({ paused }: { paused: boolean }) {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true">
    {paused ? <path d="M5 3 13 8 5 13Z" /> : <path d="M4 3h2.5v10H4zM9.5 3H12v10H9.5z" />}
  </svg>;
}

export function ChatQueue({ thread, allowQueueToggle, draftKey, account, items, pause, queueOnlyPaused, busy, sendDisabled, canChangeAccount, onChanged, onRequeue }:{
  thread: string;
  allowQueueToggle: boolean;
  draftKey: string;
  account: string;
  items: QueuedInput[];
  pause?: string;
  queueOnlyPaused?: boolean;
  busy: boolean;
  sendDisabled: boolean;
  canChangeAccount: boolean;
  onChanged: () => void;
  onRequeue: (draft: PromptDraft) => Promise<SubmissionOutcome>;
}) {
  const key = queueDraftKeyPrefix + draftKey;
  const editorID = useId();
  const [draft, setDraft] = useState<QueueDraft | undefined>(() => readRecalledDraft(key));
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  const locked = busy || pending || uncertain;
  const head = items.find(item => item.blocksFollowing ?? (item.state !== "held" && item.state !== "paused"));
  const next = !head?.continuation && (!head?.state || head.state === "pending") ? head : undefined;
  const waitingCount = items.filter(item => !item.continuation).length;
  const canToggle = allowQueueToggle && (pause ? !!items.length || queueOnlyPaused : items.some(item => item.owned));
  const toggleLabel = pause ? "전체 대기열 재개" : "전체 대기열 일시정지";
  const queued = draft?.kind === "editing" ? items.find(item => item.id === draft.id) : undefined;
  const changed = draft?.kind === "editing" && (!queued || editableText(queued) !== draft.original);

  function keep(next?: QueueDraft) {
    setDraft(next);
    try {
      if (next?.kind === "recalled") sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch { /* Keep the in-memory draft if this browser cannot store it. */ }
  }

  async function changeQueue(id: string, original: string, change: QueueChange) {
    if (locked || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    setNotice("");
    const remove = change.type === "delete";
    const recalled = draft?.kind === "editing" && draft.id === id ? draft.text : original;
    const item = items.find(item => item.id === id);
    const draftToRecall: RecalledDraft = { kind: "recalled", text: recalled, skills: item?.skills ?? [], goal: !!item?.goal, plan: !!item?.plan,
      uploads: chatUploads(item?.uploads),
      checkHistory: false, unconfirmed: true };
    // Keep the text if the tab disconnects after Codex removes the item.
    if (remove && !item?.continuation) keep(draftToRecall);
    const params = { thread_id: thread, account, queued_id: id, expected_text: original,
      ...(change.type === "edit" ? { text: change.text } :
        change.type === "reassign" ? { switch_account: true } :
        change.type === "pause" || change.type === "resume" ? { mode: change.type } : {}) };
    try {
      const result = await call<{ updated?: boolean; deleted?: boolean; check_history?: boolean }>(
        remove ? "web.queueCancel" : "web.queueUpdate", params, crypto.randomUUID());
      if ((remove ? result.deleted : result.updated) !== true) {
        throw new Error("큐 변경 결과를 확인하지 못했습니다.");
      }
      if (remove) {
        if (!item?.continuation) keep({ ...draftToRecall, checkHistory: result.check_history === true, unconfirmed: false });
        setNotice("대기열에서 뺐습니다.");
      } else if (change.type === "edit") {
        keep();
        setNotice("대기 메시지를 수정했습니다.");
      } else {
        setNotice(change.type === "pause" ? "이 입력을 일시정지했습니다." :
          change.type === "resume" ? "이 입력을 재개했습니다." : "선택한 계정으로 이 입력을 대기열에 돌려놓았습니다.");
      }
    } catch (reason) {
      const message = (reason as Error).message;
      setError(message);
      if (mutationUnconfirmed(message)) {
        setUncertain(true);
      } else if (remove) {
        keep(draft);
      }
    } finally {
      inFlight.current = false;
      setPending(false);
      onChanged();
    }
  }

  async function requeue(draft: RecalledDraft) {
    if (locked || sendDisabled || inFlight.current || draft.unconfirmed) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    setNotice("");
    keep({ ...draft, unconfirmed: true });
    try {
      const result = await onRequeue(draft);
      if (result === "accepted") keep();
      if (result === "rejected") keep(draft);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  async function togglePause() {
    if (!canToggle || locked || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await call<{ queue_resumed?: boolean; queue_paused?: boolean }>(
        pause ? "web.queueResume" : "web.queuePause",
        { thread_id: thread, account, ...(pause ? { queue_pause: pause } : {}) }, crypto.randomUUID());
      if (!(pause ? result.queue_resumed : result.queue_paused)) {
        setUncertain(true);
        setError(`${toggleLabel} 결과를 확인할 수 없습니다.`);
      }
    } catch (reason) {
      const message = (reason as Error).message;
      setError(message);
      if (mutationUnconfirmed(message)) setUncertain(true);
    } finally {
      inFlight.current = false;
      setPending(false);
      onChanged();
    }
  }

  return <>
    {(items.length > 0 || queueOnlyPaused) && <details className="queue-preview" data-toggle={!!canToggle}>
      <summary><strong>{waitingCount || !items.length ? `대기 중인 입력 ${waitingCount}개` : "이전 작업 이어가기"}</strong>
        {pause && <span className="queue-pause-status">일시정지</span>}
        {next
          ? <span className="queue-next" title={inputText(next.input)}>{inputText(next.input)}</span>
          : items.length > 0 && <span className="queue-next">{head?.state === "running" && !head.detail ? "이전 작업 진행 중" : head?.state === "pending" ? "이전 작업 시작 대기" : head?.state === "sending" ? "전송 결과 확인 필요" :
            !head && items.some(item => item.state === "paused") ? "일시정지한 입력" : "실행 보류"}</span>}
      </summary>
      {canToggle && <button className="queue-toggle" type="button" aria-label={toggleLabel} title={toggleLabel}
        disabled={locked} onClick={() => void togglePause()}>
        <QueuePauseIcon paused={!!pause} />
      </button>}
      {items.length > 0 && <ul className="queue-entries">
        {items.map(item => {
          const original = editableText(item);
          const selected = draft?.kind === "editing" && draft.id === item.id;
          const canRemove = !item.continuation || (item.state !== "pending" && (item.state !== "running" || !!item.detail));
          const canPauseItem = item.owned && !item.continuation && (item.state === "pending" || item.state === "paused");
          const itemPaused = item.state === "paused";
          const itemToggle = itemPaused ? "이 입력 재개" : "이 입력 일시정지";
          return <li key={item.id} className="queue-entry">
            <div className="queue-entry-content">
              <div className="queue-entry-meta">
                <span>{itemPaused ? "입력 일시정지" : item.state === "running" ? item.detail ? "실행 보류" : "진행 중" :
                  item.state === "sending" ? "전송 결과 확인 필요" : item.state === "held" ? "계정 전환으로 보류" :
                  item.state === "blocked" ? "실행 보류" : !pause && item.id === next?.id && !item.detail ? "다음 입력" : "대기 중"}</span>
                {item.gui ? <small>GUI 계정</small> : item.account && <small>{item.account === "default" ? "기본 계정" : item.account}</small>}
                {item.goal && <small>/goal</small>}
                {item.plan && <small>/plan</small>}
                {item.skills?.map(skill => <small key={skill.id}>{skill.name}</small>)}
                {item.uploads?.map(file => <small key={file.id}>{file.name}</small>)}
              </div>
              <p>{item.continuation ? "이전 작업 이어가기" : inputText(item.input)}</p>
              {item.detail && <small className="muted">{item.state === "held" && canChangeAccount
                ? "선택한 계정으로 이 입력을 이어서 실행할 수 있습니다." : item.detail}</small>}
              {item.owned && item.state === "held" && canChangeAccount && original !== undefined &&
                <button type="button" className="text-button" disabled={locked || !!draft}
                  onClick={() => void changeQueue(item.id, original, { type: "reassign" })}>선택한 계정으로 변경</button>}
            </div>
            {original !== undefined && canRemove && <div className="queue-actions">
              {!item.continuation && <button type="button"
                disabled={locked || !!draft || item.state === "sending" || item.state === "blocked" && !!item.blocksFollowing} onClick={() => {
                setError("");setNotice("");
                keep({ kind: "editing", id: item.id, original, text: original });
              }}>수정</button>}
              <button type="button" disabled={locked || (!!draft && (!selected || changed))}
                title={item.continuation ? "대기열에서 삭제" : "대기열에서 삭제하고 초안으로 돌리기"}
                onClick={() => void changeQueue(item.id, original, { type: "delete" })}>삭제</button>
              {canPauseItem && <button type="button" className="queue-item-toggle" aria-label={itemToggle} title={itemToggle}
                disabled={locked || !!draft} onClick={() => void changeQueue(item.id, original, { type: itemPaused ? "resume" : "pause" })}>
                <QueuePauseIcon paused={itemPaused} />
              </button>}
            </div>}
          </li>;
        })}
      </ul>}
    </details>}
    {draft && <section className="queue-editor">
      <label htmlFor={editorID}>{draft.kind === "editing" ? "대기 메시지 수정" : draft.unconfirmed ? "보관된 입력 초안" : "큐에서 뺀 메시지"}</label>
      <textarea id={editorID} rows={3} value={draft.text} onChange={e => keep({ ...draft, text: e.target.value })}
        readOnly={pending} />
      {draft.kind === "recalled" && !!draft.uploads?.length && <p>{draft.uploads.map(file => file.name).join(", ")}</p>}
      {draft.kind === "editing" && changed && <p role="status">대기 상태가 바뀌었습니다. 적어 둔 내용은 복사할 수 있습니다.</p>}
      {draft.kind === "recalled" && draft.checkHistory && <p>이미 실행을 시작했는지 대화에서 확인한 뒤 다시 추가하세요.</p>}
      {draft.kind === "recalled" && draft.unconfirmed && !pending && <p role="status">대기열 변경 결과를 대화와 대기열에서 먼저 확인해 주세요. 초안은 복사할 수 있습니다.</p>}
      <div className="queue-actions">
        {draft.kind === "editing" ? <button type="button" className="primary"
          disabled={locked || changed || (!draft.text.trim() && !queued?.uploads?.length) || draft.text === draft.original}
          onClick={() => void changeQueue(draft.id, draft.original, { type: "edit", text: draft.text })}>수정 저장</button>
          : <button type="button" className="primary" disabled={locked || sendDisabled || draft.unconfirmed || (!draft.text.trim() && !draft.uploads?.length)}
            onClick={() => void requeue(draft)}>다시 큐에 추가</button>}
        <button type="button" disabled={pending} onClick={() => { keep();setNotice(""); }}>
          {draft.kind === "editing" ? "닫기" : "초안 버리기"}
        </button>
      </div>
    </section>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {notice && <p className="delivery-notice" role="status">{notice}</p>}
  </>;
}
