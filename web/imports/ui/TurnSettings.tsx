import React, { useEffect, useState } from "react";
import { effortLabel, inheritTurnSelection, resolveTurnSelection, type ChatModel, type ChatThread, type TurnSelection } from "../contracts/web";
import { shortcutFromEvent, shortcutLabel, type ChatShortcuts } from "./chat-shortcuts";

export function TurnSettings({ chat, models, loading, modelError, retryModels, selection, onSelectionChange, shortcuts, shortcutsEnabled, deferred }: {
  chat: ChatThread;
  models: ChatModel[];
  loading: boolean;
  modelError?: string;
  retryModels: () => void;
  selection: TurnSelection;
  onSelectionChange: (selection: Partial<TurnSelection>) => void;
  shortcuts: ChatShortcuts;
  shortcutsEnabled: boolean;
  deferred: boolean;
}) {
  const [error, setError] = useState("");
  const { chatModel, selectedModel, efforts, inheritedEffort, effort, fast, modelFallback, effortFallback, fastFallback } =
    resolveTurnSelection(chat, models, selection);
  const inheritedModel = chatModel?.displayName || chatModel?.model || chat.model;
  const fastAvailable = selectedModel?.fast === true;
  const fastOn = selectedModel ? fast : selection.fast;

  function pickModel(model: string) {
    if (model && !models.some(entry => entry.model === model)) {
      setError(loading ? "모델 목록을 불러오는 중입니다." : "이 계정에서 선택할 수 없는 모델입니다.");
      return;
    }
    onSelectionChange({ model });
    setError("");
  }

  function pickEffort(effort: string) {
    if (effort && !efforts.includes(effort)) {
      setError(loading ? "모델 목록을 불러오는 중입니다." : "선택한 모델에서 사용할 수 없는 effort입니다.");
      return;
    }
    onSelectionChange({ effort });
    setError("");
  }

  useEffect(() => {
    if (!shortcutsEnabled) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.target instanceof Element && event.target.closest("dialog")) return;
      const shortcut = shortcutFromEvent(event);
      const action = shortcut ? shortcuts[shortcut] : undefined;
      if (!action) return;
      event.preventDefault();
      if (action.kind === "model") pickModel(action.value);
      else if (action.kind === "effort") pickEffort(action.value);
      else {
        onSelectionChange(inheritTurnSelection);
        setError("");
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  });

  function bindingHint(kind: "model" | "effort", value: string) {
    const keys = Object.entries(shortcuts).filter(([, action]) => action.kind === kind && action.value === value);
    return keys.map(([shortcut]) => shortcutLabel(shortcut)).join(", ");
  }

  const modelOptions: TurnOption[] = [{
    value: "", text: inheritedModel ? `${inheritedModel} (채팅 설정)` : loading ? "불러오는 중…" : "채팅 설정",
  }];
  if (selection.model && !selectedModel) modelOptions.push({
    value: selection.model, text: selection.model + (loading ? "" : " (선택 불가)"),
  });
  modelOptions.push(...models.map(model => ({
    value: model.model, text: (model.displayName || model.model) + (modelFallback && model === selectedModel ? " (계정 기본)" : ""),
    shortcut: bindingHint("model", model.model),
  })));

  const inheritedEffortLabel = selectedModel && inheritedEffort && !efforts.includes(inheritedEffort) ? "지원 안 함" : "채팅 설정";
  const effortOptions: TurnOption[] = [{
    value: "", text: effortFallback && !effort ? "모델 기본 설정" :
      inheritedEffort ? `${effortLabel(inheritedEffort)} (${inheritedEffortLabel})` : "채팅 설정",
  }];
  if (selection.effort && !selectedModel) effortOptions.push({
    value: selection.effort, text: effortLabel(selection.effort) + (loading ? "" : " (선택 불가)"),
  });
  effortOptions.push(...efforts.map(value => ({
    value, text: effortLabel(value) + (effortFallback && value === effort ? " (모델 기본)" : ""),
    shortcut: bindingHint("effort", value),
  })));

  return <>
    <TurnPicker label="모델" value={modelFallback && selectedModel ? selectedModel.model : selection.model}
      options={modelOptions} onChange={pickModel} disabled={!models.length} />
    <button type="button" className="fast-toggle" aria-label="Fast 모드" aria-pressed={fastOn}
      disabled={!fastAvailable} title={fastAvailable ? "다음 CodexM 턴의 Fast 모드" :
        fastFallback ? "이 모델은 표준 속도로 실행합니다." : "이 모델에서 Fast를 사용할 수 없습니다."}
      onClick={() => onSelectionChange({ fast: !selection.fast })}>Fast {fastOn ? "On" : "Off"}</button>
    <TurnPicker label="Reasoning effort" value={effortFallback ? effort ?? "" : selection.effort} options={effortOptions} onChange={pickEffort}
      disabled={!efforts.length && !selection.effort} />
    {error && <p className="turn-settings-note inline-error" role="alert">{error}</p>}
    {modelError && <p className="turn-settings-note" role="status">모델 목록을 불러오지 못했습니다. <button type="button" className="text-button" onClick={retryModels}>다시 시도</button></p>}
    {deferred && (selection.model || selection.effort || selection.fast) && <p className="turn-settings-note">선택한 실행 설정은 CodexM의 다음 새 턴에 적용됩니다.</p>}
  </>;
}

type TurnOption = { value: string; text: string; shortcut?: string };

function TurnPicker({ label, value, options, onChange, disabled }: {
  label: string;
  value: string;
  options: TurnOption[];
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return <span className="turn-picker">
    <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>
        {option.shortcut ? `${option.text} · ${option.shortcut}` : option.text}
      </option>)}
    </select>
    {/* Keep the native menu and keyboard handling with a separate closed label. */}
    <span className="turn-picker-value" aria-hidden="true"><span>{options.find(option => option.value === value)?.text}</span></span>
  </span>;
}
