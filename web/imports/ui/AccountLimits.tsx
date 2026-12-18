import React, { useEffect, useRef, useState } from "react";
import { call } from "../../client/data";
import type { AccountLimits as Limits } from "../contracts/web";
import { AccountReads } from "./account-reads";
import { UsageDialog } from "./UsageDialog";

export function usageCache() {
  return new AccountReads<Limits>(60_000, value => !value.loading);
}

export function AccountLimits({ account, label, online, cache, identity, generation }: {
  account: string; label: string; online: boolean; cache: AccountReads<Limits>; identity: string; generation?: number;
}) {
  const [saved, setLimits] = useState<{ generation?: number; value: Limits }>();
  const limits = cache.peek(identity, generation) ?? (saved?.generation === generation ? saved?.value : undefined);
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(!limits);
  const [error, setError] = useState(false);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const refreshed = useRef(0);
  useEffect(() => {
    if (!online) return;
    let stopped = false;
    let pending = false;
    if (!cache.peek(identity, generation)) setChecking(true);
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (stopped || pending || document.visibilityState === "hidden") return;
      clearTimeout(timer);
      pending = true;
      let delay = 60_000;
      try {
        const force = refreshAttempt !== refreshed.current;
        refreshed.current = refreshAttempt;
        const value = await cache.read(identity, generation, () =>
          call<Limits>("web.usage", { account, refresh_usage: force }), force);
        if (!stopped) {
          setChecking(value.loading);
          setError(false);
          if (!value.loading) setLimits({ generation, value });
        }
        delay = value.loading ? 1_500 : Math.max(1000, cache.remaining(identity));
      } catch {
        if (!stopped) {
          setChecking(false);
          setError(true);
        }
      } finally {
        pending = false;
        if (!stopped) timer = setTimeout(refresh, delay);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [account, online, cache, identity, generation, refreshAttempt]);

  function refresh() {
    setChecking(true);
    setRefreshAttempt(attempt => attempt + 1);
  }

  return <>
    <button type="button" className="account-limits" aria-label="사용량 및 리셋 쿠폰" aria-haspopup="dialog" aria-busy={checking}
      aria-description={`5시간 ${remainingLabel(limits?.fiveHour)}, 주간 ${remainingLabel(limits?.week)}`}
      title="다음 초기화 일정과 리셋 쿠폰 보기" onClick={() => setOpen(true)}>
      <LimitBar label="5h" description="5시간" remaining={limits?.fiveHour} loading={checking} />
      <LimitBar label="주간" description="주간" remaining={limits?.week} loading={checking} />
    </button>
    {open && <UsageDialog account={account} label={label} limits={limits} checking={checking} error={error}
      online={online} onRefresh={refresh} onClose={() => setOpen(false)} />}
  </>;
}

function remainingLabel(remaining?: number | null) {
  return remaining == null ? "미확인" : `${remaining}% 남음`;
}

function LimitBar({ label, description, remaining, loading }: {
  label: string;
  description: string;
  remaining?: number | null;
  loading?: boolean;
}) {
  const name = `${description} 남은 한도`;
  const unknown = loading ? "확인 중" : "미확인";
  return <span className="account-limit" title={`${name} ${remaining == null ? unknown : `${remaining}%`}`}>
    <span>{label}</span>
    {remaining == null
      ? <span className="limit-track" aria-hidden="true" />
      : <meter aria-label={name} aria-valuetext={`${remaining}% 남음`} min={0} max={100} value={remaining} />}
    <span aria-label={remaining == null ? `${name} ${unknown}` : undefined}>{remaining == null
      ? loading ? <i className="part-spinner" aria-hidden="true" /> : "—"
      : `${remaining}%`}</span>
  </span>;
}
