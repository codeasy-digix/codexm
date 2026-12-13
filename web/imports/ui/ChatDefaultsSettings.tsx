import React, { useState } from "react";
import { method } from "../../client/data";
import type { ChatSettings, ChatSettingsPatch } from "../contracts/chat-settings";
import { effortLabel, modelsForPicker, type Catalog } from "../contracts/web";
import { useChatModels } from "./chat-hooks";

export function ChatDefaultsSettings({ admin, accounts, values, defaultLabel, available, error }: {
  admin: boolean;
  accounts: Catalog["accounts"];
  values: ChatSettings;
  defaultLabel: string;
  available: boolean;
  error?: string;
}) {
  const [patch, setPatch] = useState<ChatSettingsPatch>({});
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error?: boolean; message: string }>();
  const changes = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  const hasChanges = Object.keys(changes).length !== 0;
  const account = (admin ? patch.account || values.account?.value : "") || "default";
  const validAccount = account === "default" || accounts.some(candidate => candidate.name === account);
  const { models, loading, error: modelError, retry } = useChatModels(available && validAccount, account);
  const selected = models.find(option => option.model === patch.model);
  const efforts = [...new Set((selected ? [selected] : models).flatMap(option => option.efforts))];

  function change(next: ChatSettingsPatch) {
    setPatch(current => ({ ...current, ...next }));
    setFeedback(undefined);
  }

  async function apply(event: React.FormEvent) {
    event.preventDefault();
    if (saving || !available || !hasChanges) return;
    if (patch.account && !validAccount || patch.model && !selected || patch.effort && !efforts.includes(patch.effort) ||
        patch.fast === true && selected && !selected.fast) {
      setFeedback({ error: true, message: "선택한 계정과 모델에서 지원하는 조합을 골라 주세요." });
      return;
    }
    setSaving(true);
    setFeedback(undefined);
    try {
      await method("codexm.applyChatDefaults", [changes]);
      setPatch({});
      setFeedback({ message: "선택한 항목을 전체 채팅에 적용했습니다." });
    } catch (reason) {
      setFeedback({ error: true, message: (reason as Error).message });
    } finally { setSaving(false); }
  }

  return <form className="dialog-form chat-defaults" onSubmit={event => void apply(event)}>
    <p className="muted">선택한 값을 전체 채팅에 한 번 적용합니다. 이후 채팅에서 바꾼 값은 해당 채팅에 저장됩니다.</p>
    <div className="chat-defaults-fields">
      {admin && <label>계정<select value={patch.account ?? ""} disabled={saving || !available}
        onChange={event => change({ account: event.target.value || undefined })}>
        <option value="">계정 선택</option><option value="default">{defaultLabel}</option>
        {!validAccount && patch.account && <option value={patch.account}>{patch.account} (선택 불가)</option>}
        {accounts.map(candidate => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
      </select></label>}
      <label>모델<select value={patch.model ?? ""} disabled={saving || !available}
        onChange={event => change({ model: event.target.value || undefined })}>
        <option value="">모델 선택</option>
        {patch.model && !selected && <option value={patch.model}>{patch.model}{!loading && " (선택 불가)"}</option>}
        {modelsForPicker(models).map(option => <option key={option.model} value={option.model}>{option.displayName || option.model}</option>)}
      </select></label>
      <label>Reasoning effort<select value={patch.effort ?? ""} disabled={saving || !available}
        onChange={event => change({ effort: event.target.value || undefined })}>
        <option value="">Effort 선택</option>
        {patch.effort && !efforts.includes(patch.effort) && <option value={patch.effort}>
          {effortLabel(patch.effort)}{!loading && " (선택 불가)"}
        </option>}
        {efforts.map(effort => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
      </select></label>
      <label>Fast 모드<select value={patch.fast === undefined ? "" : patch.fast ? "on" : "off"} disabled={saving || !available}
        onChange={event => change({ fast: event.target.value ? event.target.value === "on" : undefined })}>
        <option value="">Fast 모드 선택</option>
        <option value="on">On</option><option value="off">Off</option>
      </select></label>
    </div>
    {loading && <p role="status">모델 목록을 불러오는 중…</p>}
    {modelError && <p role="status">모델 목록을 불러오지 못했습니다. <button type="button" className="text-button" onClick={retry}>다시 시도</button></p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {feedback && <p className={feedback.error ? "inline-error" : undefined} role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
    <div className="button-row">
      <button className="primary" type="submit" disabled={!available || saving || !hasChanges}>
        {saving ? "적용 중…" : "전체 채팅에 적용"}
      </button>
    </div>
  </form>;
}
