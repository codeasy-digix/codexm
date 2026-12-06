const chatPath = /^\/chat\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/?$/i;

function destination(value) {
  if (typeof value === "string" && value.trim()) {
    try {
      const url = new URL(value, self.location.origin);
      if (url.origin === self.location.origin && (url.pathname === "/" || chatPath.test(url.pathname))) {
        return url.pathname === "/" ? "/" : url.pathname.replace(/\/$/, "").toLowerCase();
      }
    } catch { /* Another notification field may have a valid route. */ }
  }
  return null;
}

function selectChat(client, path) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = accepted => {
      clearTimeout(timer);
      port1.close();
      resolve(accepted);
    };
    const timer = setTimeout(() => finish(false), 500);
    port1.onmessage = event => finish(event.data === true);
    try { client.postMessage({ type: "codexm:notification", path }, [port2]); }
    catch {
      port2.close();
      finish(false);
    }
  });
}

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("message", event => {
  if (event.data?.type === "codexm:push-routing") event.ports[0]?.postMessage(true);
});

self.addEventListener("push", event => {
  if (!event.notification && !event.data) return;
  let payload = {};
  try { payload = event.data?.json() ?? {}; } catch { /* Show a generic alert. */ }
  const notification = event.notification ?? payload?.notification ?? payload;
  const url = destination(notification?.data?.url) ?? destination(notification?.navigate) ?? destination(payload?.url);
  // Let the original declarative notification handle delivery if its route
  // is unavailable to this worker.
  if (event.notification && !url) return;
  const title = typeof notification?.title === "string" && notification.title.trim() ? notification.title :
    payload?.test === true ? "테스트 알림" : "작업 완료";
  const tag = typeof notification?.tag === "string" && /^[a-f0-9]{32}$/.test(notification.tag) ? notification.tag : undefined;
  event.waitUntil(self.registration.showNotification(title, {
    body: typeof notification?.body === "string" ? notification.body : undefined,
    icon: "/icons/icon-192.png",
    tag,
    data: { url: url ?? "/" },
  }));
});

let latestClick;
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const path = destination(event.notification.data?.url) ?? destination(event.notification.navigate) ?? "/";
  const url = new URL(path, self.location.origin);
  // A WindowClient can report its previous URL after a PWA resumes.
  // Only a fresh, marked navigation or the page's acknowledgement confirms it.
  const click = latestClick = crypto.randomUUID();
  url.searchParams.set("push", click);
  event.waitUntil((async () => {
    const windows = (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .filter(client => client.frameType !== "nested" && destination(client.url) !== null);
    const existing = windows.find(client => destination(client.url) === path) ?? windows[0];
    if (latestClick !== click) return;
    if (existing) {
      // A WindowClient can still report the URL from before SPA navigation.
      // Let the focused app select the chat and acknowledge its actual route.
      try {
        const focused = await existing.focus();
        if (latestClick !== click || await selectChat(focused, path)) return;
      } catch { /* Fall back to navigation if the old window is unavailable. */ }
      if (latestClick !== click) return;
      try {
        const navigated = await existing.navigate(url.href);
        if (latestClick !== click) return;
        if (navigated?.url === url.href) return navigated.focus();
      } catch { /* A new window can still open the chat. */ }
    }
    if (latestClick !== click) return;
    const opened = await self.clients.openWindow(url.href);
    if (latestClick === click && opened && opened.url !== url.href) await selectChat(opened, path);
  })());
});
