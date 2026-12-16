import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { method, watchChatSettings } from "../../client/data";
import { effectiveChatSettings, emptyChatSettings, parseChatSettings, updateChatSettings, type ChatSettings, type ChatSettingsPatch } from "../contracts/chat-settings";

const storageKey = (principal: string, thread: string) => `codexm.chat-settings.${principal}.${thread || "new"}`;

function decodeChatSettings(raw: string | null) {
  try { return parseChatSettings(JSON.parse(raw || "null")); }
  catch { return null; }
}

function readBrowserSettings(key: string) {
  try { return decodeChatSettings(localStorage.getItem(key)); }
  catch { return null; }
}

export function useChatSettings(principal: string, thread: string, defaults: ChatSettings, online: boolean) {
  const key = storageKey(principal, thread);
  const draftKey = storageKey(principal, "");
  const storedDraft = useMemo(() => readBrowserSettings(draftKey), [draftKey]);
  const [draft, setDraft] = useState<{ key: string; values: ChatSettings }>();
  const [remote, setRemote] = useState<{ key: string; values?: ChatSettings; ready: boolean; error: string }>();
  const [attempt, setAttempt] = useState(0);
  const [writes, setWrites] = useState<{ key: string }[]>([]);
  const [failedWrite, setFailedWrite] = useState("");
  const current = remote?.key === key ? remote : undefined;
  const values = thread ? current?.values : draft?.key === draftKey ? draft.values : storedDraft;

  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === draftKey) setDraft({ key: draftKey, values: decodeChatSettings(event.newValue) ?? emptyChatSettings });
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [draftKey]);

  useLayoutEffect(() => {
    // Keep the last values visible while reconnecting, with controls disabled.
    setRemote(previous => previous?.key === key ? { ...previous, ready: false, error: "" } : undefined);
    if (!principal || !thread || !online) return;
    let active = true;
    let values: ChatSettings | undefined;
    let error = "";
    const imported = key + ".imported";
    let legacy: ChatSettings | null = null;
    try {
      if (!localStorage.getItem(imported)) legacy = readBrowserSettings(key);
    } catch { /* A browser with storage disabled can still use server settings. */ }
    let importing = !!legacy && Object.keys(legacy).length > 0;
    function show() {
      if (!active) return;
      setRemote(previous => ({
        key, values: values ?? (previous?.key === key ? previous.values : undefined),
        ready: values !== undefined && !importing && !error, error,
      }));
    }
    const stop = watchChatSettings(principal, thread, next => {
      values = next;
      show();
    }, () => {
      error = "채팅 실행 설정을 불러오지 못했습니다.";
      show();
    });
    if (importing) void method("codexm.saveChatSettings", [thread, legacy, true]).then(() => {
      // Leave the original browser value available if this release rolls back.
      try { localStorage.setItem(imported, "1"); } catch { /* Import is idempotent on the server. */ }
      importing = false;
      show();
    }, () => {
      importing = false;
      error = "이 브라우저의 기존 채팅 실행 설정을 옮기지 못했습니다.";
      show();
    });
    return () => { active = false; stop(); };
  }, [key, principal, thread, online, attempt]);

  async function edit(threadId: string, patch: ChatSettingsPatch) {
    const target = storageKey(principal, threadId);
    if (!threadId) {
      const saved = readBrowserSettings(draftKey) ?? (draft?.key === draftKey ? draft.values : emptyChatSettings);
      const next = updateChatSettings(saved, patch, field => defaults[field]?.revision ?? 0);
      setDraft({ key: draftKey, values: next });
      try { localStorage.setItem(draftKey, JSON.stringify(next)); } catch { /* Keep the new-chat selection in this tab. */ }
      return;
    }
    const write = { key: target };
    setWrites(previous => [...previous, write]);
    setFailedWrite(error => error === target ? "" : error);
    try {
      await method("codexm.saveChatSettings", [threadId, patch]);
    } catch {
      setFailedWrite(target);
    } finally { setWrites(previous => previous.filter(pending => pending !== write)); }
  }
  return {
    settings: effectiveChatSettings(defaults, values ?? emptyChatSettings), edit,
    ready: !thread || current?.ready === true, saving: writes.some(write => write.key === key),
    readError: current?.error || "",
    saveError: failedWrite === key ? "채팅 실행 설정을 저장하지 못했습니다. 다시 선택해 주세요." : "",
    retry: () => setAttempt(count => count + 1),
  };
}
