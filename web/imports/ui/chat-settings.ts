import { useEffect, useMemo, useState } from "react";
import { effectiveChatSettings, emptyChatSettings, parseChatSettings, updateChatSettings, type ChatSettings, type ChatSettingsPatch } from "../contracts/chat-settings";

function decodeChatSettings(raw: string | null) {
  try { return parseChatSettings(JSON.parse(raw || "null")); }
  catch { return null; }
}

function readChatSettings(key: string) {
  try { return decodeChatSettings(localStorage.getItem(key)); }
  catch { return null; }
}

export function useChatSettings(principal: string, thread: string, defaults: ChatSettings) {
  const prefix = `codexm.chat-settings.${principal}.`;
  const keyFor = (id: string) => prefix + (id || "new");
  const key = keyFor(thread);
  const stored = useMemo(() => readChatSettings(key), [key]);
  const [edited, setEdited] = useState<Record<string, ChatSettings>>({});
  const settings = effectiveChatSettings(defaults, edited[key] ?? stored ?? emptyChatSettings);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      const target = event.key;
      if (target?.startsWith(prefix))
        setEdited(current => ({ ...current, [target]: decodeChatSettings(event.newValue) ?? emptyChatSettings }));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [prefix]);

  function edit(threadId: string, patch: ChatSettingsPatch) {
    const target = keyFor(threadId);
    const current = readChatSettings(target) ?? edited[target] ?? emptyChatSettings;
    const next = updateChatSettings(current, patch, field => defaults[field]?.revision ?? 0);
    setEdited(previous => ({ ...previous, [target]: next }));
    try { localStorage.setItem(target, JSON.stringify(next)); } catch { /* Keep selections for this tab. */ }
  }
  return { settings, edit };
}
