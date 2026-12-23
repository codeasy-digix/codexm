import { Meteor } from "meteor/meteor";
import { useEffect, useState } from "react";
import type { CatalogSection, ChatThread } from "../contracts/web";

type Batch = { threads: ChatThread[]; checked: number; missed: number; done: boolean };
const readers = new Map<string, (batch: Batch) => void>();
(Meteor as any).connection.registerStoreClient("codexm_recent_search", {
  update(message: { id: string; msg: string; fields?: { batch?: Batch } }) {
    if (message.fields?.batch && (message.msg === "added" || message.msg === "changed"))
      readers.get(message.id)?.(message.fields.batch);
  },
  saveOriginals() {},
  retrieveOriginals() { return new Map(); },
});

type Results = Batch & { key: string; failed?: boolean; visible: number };
export function useRecentSearch(enabled: boolean, query: string, project: string, section: CatalogSection, revision: number) {
  const text = query.trim();
  const key = enabled && text ? JSON.stringify([text, project, section, revision]) : "";
  const [result, setResult] = useState<Results>();
  useEffect(() => {
    setResult(undefined);
    if (!key) return;
    const id = crypto.randomUUID();
    const rows = new Map<string, ChatThread>();
    let stopped = false;
    let subscription: { stop: () => void } | undefined;
    const timer = window.setTimeout(() => {
      readers.set(id, batch => {
        if (stopped) return;
        if (!batch.checked) rows.clear();
        for (const row of batch.threads) rows.set(row.id, row);
        const threads = [...rows.values()];
        setResult(prev => ({ ...batch, threads, key, visible: prev?.key === key ? prev.visible : 50 }));
      });
      subscription = Meteor.subscribe("codexm.recentSearch", id, text, project, section, {
        onStop(error: unknown) {
          if (!stopped && error) setResult({ key, failed: true, threads: [...rows.values()], visible: 50, checked: 0, missed: 0, done: true });
        },
      });
    }, 320);
    const cancel = () => {
      stopped = true;
      window.clearTimeout(timer);
      readers.delete(id);
      subscription?.stop();
    };
    window.addEventListener("pagehide", cancel);
    return () => { window.removeEventListener("pagehide", cancel); cancel(); };
  }, [key, text, project, section]);
  const current = result?.key === key ? result : undefined;
  return {
    current,
    more: () => setResult(prev => prev && { ...prev, visible: prev.visible + 50 }),
  };
}
