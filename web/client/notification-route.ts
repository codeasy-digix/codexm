import { chatIdFromPath, chatPath } from "../imports/contracts/web";

export const notificationRouteEvent = "codexm:notification-route";

export function isNotificationEntry() {
  return history.state?.codexmNotification === true || new URLSearchParams(location.search).has("push");
}

// Accept the route before React mounts or remounts after authentication.
// Acknowledgement refers to the actual address, even during startup.
const worker = navigator.serviceWorker;
worker?.addEventListener("message", (event: MessageEvent) => {
  const port = event.ports[0];
  if (event.origin !== location.origin || event.data?.type !== "codexm:notification" ||
      typeof event.data.path !== "string" || !port) return;
  const id = chatIdFromPath(event.data.path);
  if (!id && event.data.path !== "/") return;
  const next = chatPath(id);
  const changed = location.pathname !== next;
  try {
    if (changed) history.pushState({ codexmNotification: true }, "", next);
    else if (!id) history.replaceState({ ...history.state, codexmNotification: true }, "");
    window.dispatchEvent(new CustomEvent(notificationRouteEvent, { detail: { changed } }));
    port.postMessage(location.pathname === next);
  } catch {
    port.postMessage(false);
  } finally { port.close(); }
});
worker?.startMessages?.();
