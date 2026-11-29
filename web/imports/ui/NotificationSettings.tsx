import React, { useEffect, useState } from "react";
import {
  applicationKey, browserPushManager, PushRequestError, pushAction, pushSupported, registerPushSubscription, type PushRegistration,
} from "../../client/push";

type Status = PushRegistration & { manager: PushManager; publicKey: string; subscription: PushSubscription | null };

function subscriptionError(reason: unknown, homeScreen: boolean) {
  const error = reason instanceof DOMException || reason instanceof Error ? reason : null;
  if (error?.name === "NotAllowedError") {
    return homeScreen
      ? "기기가 푸시 구독을 거부했습니다 (NotAllowedError). CodexM을 완전히 종료한 뒤 홈 화면에서 다시 열어 주세요."
      : "브라우저가 푸시 구독을 거부했습니다 (NotAllowedError). 이 사이트의 알림 권한을 확인해 주세요.";
  }
  return error ? `기기 푸시 구독 실패 (${error.name}) · ${error.message}` : "기기의 푸시 구독을 만들 수 없습니다.";
}

export function NotificationSettings({ thread }: { thread?: string }) {
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const supported = pushSupported();
  const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone;

  useEffect(() => {
    if (!supported) return;
    let closed = false;
    void (async () => {
      try {
        const manager = await browserPushManager();
        const subscription = await manager.getSubscription();
        const server = await pushAction<PushRegistration & { publicKey: string }>("status", { endpoint: subscription?.endpoint });
        const recovered = subscription && !server.expired ? await registerPushSubscription(subscription, "restore") : server;
        if (!closed) setStatus({ ...server, ...recovered, manager, subscription });
      } catch (reason) {
        if (!closed) setError((reason as Error).message);
      }
    })();
    return () => { closed = true; };
  }, [supported]);

  async function clearExpired(current: Status) {
    setStatus({ ...current, subscribed: false, expired: true });
    if (!current.subscription) return;
    await current.subscription.unsubscribe();
    const remaining = await current.manager.getSubscription();
    if (remaining?.endpoint === current.subscription.endpoint) throw new Error("만료된 구독을 지우지 못했습니다. 홈 화면에서 앱을 다시 연 뒤 시도해 주세요.");
    setStatus({ ...current, subscription: remaining, subscribed: false, expired: false });
  }

  async function change(action: "enable" | "disable" | "test") {
    if (!status || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action === "enable") {
        if (status.expired && status.subscription) {
          await clearExpired(status);
          setNotice("이 기기에서 알림을 다시 켜 주세요.");
          return;
        }
        // Start the browser permission flow directly from the user gesture.
        let subscription = status.subscription;
        if (!subscription) {
          try {
            subscription = await status.manager.subscribe({
              userVisibleOnly: true, applicationServerKey: applicationKey(status.publicKey),
            });
          } catch (reason) {
            setError(subscriptionError(reason, Boolean(standalone)));
            return;
          }
        }
        setStatus({ ...status, subscription });
        const registered = await registerPushSubscription(subscription, "subscribe");
        setStatus({ ...status, ...registered, expired: Boolean(registered.expired), subscription });
        if (!registered.subscribed) {
          setError("이 기기의 푸시 구독이 만료됐습니다. 알림을 다시 켜 주세요.");
          return;
        }
        setNotice("이 기기에서 완료 알림을 받습니다.");
      } else if (action === "disable") {
        await pushAction("unsubscribe", { endpoint: status.subscription?.endpoint });
        await status.subscription?.unsubscribe();
        setStatus({ ...status, subscription: null, subscribed: false, expired: false });
        setNotice("이 기기의 완료 알림을 껐습니다.");
      } else {
        const result = await pushAction<{ accepted?: boolean }>("test", { endpoint: status.subscription?.endpoint, thread });
        if (result.accepted !== true) throw new Error("테스트 알림 전송을 확인하지 못했습니다. 기기의 알림을 확인해 주세요.");
        setNotice("테스트 알림을 보냈습니다.");
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "알림 요청을 처리하지 못했습니다.";
      if (action === "test" && reason instanceof PushRequestError && reason.status === 410) {
        await clearExpired(status).catch(() => {});
      }
      setError(action === "enable" ? `CodexM 서버 등록 실패 · ${message}` : message);
    } finally { setBusy(false); }
  }

  return <div className="dialog-form">
    <p>채팅 작업이 끝나면 이 기기로 알림을 보냅니다. 알림을 누르면 해당 채팅이 열립니다.</p>
    {!standalone && <p className="muted">iPhone이나 iPad에서는 홈 화면에 추가한 CodexM을 열어 알림을 켜세요.</p>}
    {!supported && standalone && <p className="muted">이 브라우저에서 웹 푸시 알림을 사용할 수 없습니다.</p>}
    {supported && !status && !error && <p role="status">알림 설정을 읽고 있습니다…</p>}
    {status?.expired && !error && <p className="muted">기기의 푸시 구독이 만료됐습니다.</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {status && <div className="button-row">
      {status.subscribed ? <>
        <button type="button" disabled={busy} onClick={() => void change("disable")}>알림 끄기</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void change("test")}>테스트 알림</button>
      </> : <button type="button" className="primary" disabled={busy} onClick={() => void change("enable")}>
        {status.expired && status.subscription ? "만료된 알림 구독 정리" : "이 기기에서 알림 켜기"}
      </button>}
    </div>}
  </div>;
}
