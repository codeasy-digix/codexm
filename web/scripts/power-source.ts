import { setTimeout as delay } from "node:timers/promises";

export type Power = "AC" | "Battery";

export function powerSource(text: string): Power | undefined {
  return /^Now drawing from '(AC|Battery) Power'/m.exec(text)?.[1] as Power | undefined;
}

// A fresh start on battery is a baseline, never an unplug event.
export function watchPower(notify: (signal: AbortSignal) => Promise<void>) {
  let previous: Power | undefined;
  let pending: AbortController | undefined;
  return {
    observe(text: string) {
      const current = powerSource(text);
      if (!current || current === previous) return;
      const unplugged = previous === "AC" && current === "Battery";
      previous = current;
      pending?.abort();
      if (!unplugged) return;
      pending = new AbortController();
      return notify(pending.signal);
    },
    stop() { pending?.abort(); },
  };
}

export async function notifyUnplugged(
  signal: AbortSignal,
  send: () => Promise<{ accepted: number }>,
  wait = (ms: number) => delay(ms, undefined, { signal }),
) {
  // Network and power may disappear together. Replug cancels the remaining attempts.
  for (let attempt = 0; attempt < 31 && !signal.aborted; attempt++) {
    if (attempt) await wait(attempt === 1 ? 5_000 : 30_000).catch(() => {});
    if (signal.aborted) return;
    try {
      if ((await send()).accepted > 0) return true;
    } catch { /* CodexM may still be starting. */ }
  }
  if (!signal.aborted) return false;
}
