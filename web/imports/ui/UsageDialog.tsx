import React, { useRef, useState } from "react";
import { call } from "../../client/data";
import type { AccountLimits, ResetCredit, ResetCreditOutcome } from "../contracts/web";
import { Modal } from "./Modal";

const dateFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "short", day: "numeric", weekday: "short",
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

const outcomes: Record<ResetCreditOutcome, string> = {
  reset: "리셋 쿠폰을 사용했습니다.",
  nothingToReset: "현재 초기화할 수 있는 사용량이 없습니다.",
  noCredit: "이 쿠폰을 현재 사용할 수 없습니다.",
  alreadyRedeemed: "이미 사용된 쿠폰입니다.",
};

function UsageTime({ seconds, unknown = "일정 미확인" }: { seconds?: number; unknown?: string }) {
  const date = new Date((seconds ?? 0) * 1000);
  return seconds && seconds > 0 && Number.isFinite(date.getTime())
    ? <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>
    : <span>{unknown}</span>;
}

function creditStatus(credit: ResetCredit) {
  const status = credit.status.toLowerCase();
  if (status === "redeemed" || status === "used") return "사용됨";
  if (credit.expiresAt && credit.expiresAt * 1000 <= Date.now()) return "만료됨";
  if (status === "available") return "사용 가능";
  if (status === "redeeming") return "사용 처리 중";
  return "상태 미확인";
}

export function UsageDialog({ account, label, limits, checking, error, online, onRefresh, onClose }: {
  account: string;
  label: string;
  limits?: AccountLimits;
  checking: boolean;
  error: boolean;
  online: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const [confirm, setConfirm] = useState<{ credit: ResetCredit; revision: string }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [resolved, setResolved] = useState<Set<string>>(() => new Set());
  const sending = useRef(false);
  const summary = limits?.resetCredits;
  const dates = [
    { name: "5시간", remaining: limits?.fiveHour, reset: limits?.fiveHourResetsAt },
    { name: "주간", remaining: limits?.week, reset: limits?.weekResetsAt },
  ];

  async function useCredit() {
    if (!confirm || !online || sending.current) return;
    sending.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const { outcome } = await call<{ outcome: ResetCreditOutcome }>("web.usageReset", {
        account, usage_revision: confirm.revision, credit_id: confirm.credit.id,
      }, crypto.randomUUID());
      if (outcome !== "nothingToReset") setResolved(current => new Set(current).add(confirm.credit.id));
      setMessage({ text: outcomes[outcome] });
    } catch (reason) {
      setMessage({ text: (reason as Error).message, error: true });
    } finally {
      sending.current = false;
      setBusy(false);
      setConfirm(undefined);
      onRefresh();
    }
  }

  return <Modal title="사용량 및 리셋 쿠폰" onClose={() => { if (!sending.current) onClose(); }} className="usage-dialog">
    <div className="usage-account"><strong>{label}</strong>
      <button type="button" className="text-button" onClick={onRefresh} disabled={!online || checking || busy}>새로고침</button>
    </div>
    <dl className="usage-schedule" aria-label="다음 초기화 일정">
      {dates.map(({ name, remaining, reset }) => <div key={name}>
        <dt>{name} · {remaining == null ? "잔여 한도 미확인" : `${remaining}% 남음`}</dt>
        <dd><UsageTime seconds={reset} /></dd>
      </div>)}
    </dl>
    {!online || error ? <p className="muted" role="status">현재 사용량을 갱신할 수 없습니다.</p> :
      checking && <p className="muted" role="status">사용량을 확인하고 있습니다…</p>}
    <section aria-label="리셋 쿠폰">
      <h3>리셋 쿠폰 {summary && <small>{summary.availableCount}장 사용 가능</small>}</h3>
      {!summary ? <p className="muted">{checking ? "쿠폰 정보를 확인하고 있습니다…" : "이 계정의 쿠폰 정보가 제공되지 않았습니다."}</p> :
        !summary.credits?.length && <p className="muted">{summary.availableCount === 0
          ? "사용 가능한 리셋 쿠폰이 없습니다." : "이 계정의 쿠폰 상세 목록이 제공되지 않았습니다."}</p>}
      {!!summary?.credits?.length && <ul className="reset-credit-list">
        {summary.credits.map((credit, index) => {
          const status = resolved.has(credit.id) ? "갱신 대기" : creditStatus(credit);
          const title = credit.title || "Codex 리셋 쿠폰";
          const canUse = !!limits?.revision && credit.id && credit.resetType === "codexRateLimits" &&
            status === "사용 가능" && online && !checking && !error && !confirm;
          return <li key={credit.id || index}>
            <div><strong>{title}</strong><small>{status} · 만료 <UsageTime seconds={credit.expiresAt} unknown="기한 없음" /></small>
              {credit.description && <p className="muted">{credit.description}</p>}
            </div>
            {status === "사용 가능" && <button type="button" disabled={!canUse} onClick={() => {
              if (!limits?.revision) return;
              setConfirm({ credit, revision: limits.revision });
              setMessage(undefined);
            }}>사용</button>}
          </li>;
        })}
      </ul>}
    </section>
    {confirm && <div className="reset-credit-confirm" aria-label="리셋 쿠폰 사용 확인">
      <p><strong>{confirm.credit.title || "리셋 쿠폰"}</strong> 1장을 사용해 <strong>{label}</strong>의 Codex 사용량을 초기화할까요?</p>
      <div className="button-row">
        <button type="button" autoFocus disabled={busy} onClick={() => setConfirm(undefined)}>취소</button>
        <button type="button" className="primary" disabled={busy || !online} onClick={() => void useCredit()}>
          {busy ? "적용 중…" : "쿠폰 사용 확인"}
        </button>
      </div>
    </div>}
    {message && <p role={message.error ? "alert" : "status"} className={message.error ? "inline-error" : "usage-result"}>{message.text}</p>}
  </Modal>;
}
