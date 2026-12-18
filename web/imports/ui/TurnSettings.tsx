import React, { useEffect, useState } from "react";
import { effortLabel, inheritTurnSelection, modelsForPicker, resolveTurnSelection, type ChatModel, type ChatThread, type TurnSelection } from "../contracts/web";
import { HeaderPicker } from "./HeaderPicker";
import { shortcutFromEvent, shortcutLabel, type ChatShortcuts } from "./chat-shortcuts";

export function TurnSettings({ chat, models, loading, disabled, modelError, retryModels, selection, onSelectionChange, shortcuts, shortcutsEnabled, deferred }: {
  chat: ChatThread;
  models: ChatModel[];
  loading: boolean;
  disabled: boolean;
  modelError?: string;
  retryModels: () => void;
  selection: TurnSelection;
  onSelectionChange: (selection: Partial<TurnSelection>) => void;
  shortcuts: ChatShortcuts;
  shortcutsEnabled: boolean;
  deferred: boolean;
}) {
  const [error, setError] = useState("");
  const { inheritedModel, compatibleInheritedEffort, selectedModel, efforts, effort, fast, fastFallback } =
    resolveTurnSelection(chat, models, selection);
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
    if (disabled || !shortcutsEnabled) return;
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

  const modelOptions = modelsForPicker(models).map(model => ({
    value: model.model, text: model.displayName || model.model, isDefault: model.model === inheritedModel?.model,
    shortcut: bindingHint("model", model.model),
  }));
  const effortOptions = efforts.map(value => ({
    value, text: effortLabel(value), isDefault: value === compatibleInheritedEffort,
    shortcut: bindingHint("effort", value),
  }));

  return <>
    <HeaderPicker label="모델" value={selectedModel?.model ?? ""} options={modelOptions} disabled={disabled || !models.length}
      loading={loading} placeholder={loading ? "모델" : selection.model || chat.model || "모델"}
      onChange={value => pickModel(value === inheritedModel?.model ? "" : value)} />
    <button type="button" className="fast-toggle" aria-label="Fast 모드" aria-pressed={fastOn}
      disabled={disabled || !fastAvailable} title={fastAvailable ? "다음 CodexM 턴의 Fast 모드" :
        fastFallback ? "이 모델은 표준 속도로 실행합니다." : "이 모델에서 Fast를 사용할 수 없습니다."}
      onClick={() => onSelectionChange({ fast: !selection.fast })}>Fast {fastOn ? "On" : "Off"}</button>
    <HeaderPicker label="Reasoning effort" value={effort ?? ""} options={effortOptions} disabled={disabled || !efforts.length}
      loading={loading} placeholder={effort ? effortLabel(effort) : "Effort"}
      onChange={value => pickEffort(value === compatibleInheritedEffort ? "" : value)} />
    {error && <p className="turn-settings-note inline-error" role="alert">{error}</p>}
    {modelError && <p className="turn-settings-note" role="status">모델 목록을 불러오지 못했습니다. <button type="button" className="text-button" onClick={retryModels}>다시 시도</button></p>}
    {deferred && (selection.model || selection.effort || selection.fast) && <p className="turn-settings-note">선택한 실행 설정은 CodexM의 다음 새 턴에 적용됩니다.</p>}
  </>;
}
