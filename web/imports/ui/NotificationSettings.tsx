import React, { useEffect, useState } from "react";
import { applicationKey, browserPushManager, pushAction, pushSupported } from "../../client/push";

type Status = { manager: PushManager; publicKey: string; subscription: PushSubscription | null; subscribed: boolean };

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
        const server = await pushAction<{ publicKey: string; subscribed: boolean }>("status", { endpoint: subscription?.endpoint });
        if (!closed) setStatus({ manager, subscription, ...server });
      } catch (reason) {
        if (!closed) setError((reason as Error).message);
      }
    })();
    return () => { closed = true; };
  }, [supported]);

  async function change(action: "enable" | "disable" | "test") {
    if (!status || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action === "enable") {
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
        await pushAction("subscribe", { subscription: subscription.toJSON() });
        setStatus({ ...status, subscription, subscribed: true });
        setNotice("이 기기에서 완료 알림을 받습니다.");
      } else if (action === "disable") {
        await pushAction("unsubscribe", { endpoint: status.subscription?.endpoint });
        await status.subscription?.unsubscribe();
        setStatus({ ...status, subscription: null, subscribed: false });
        setNotice("이 기기의 완료 알림을 껐습니다.");
      } else {
        await pushAction("test", { endpoint: status.subscription?.endpoint, thread });
        setNotice("테스트 알림을 보냈습니다.");
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "알림 요청을 처리하지 못했습니다.";
      setError(action === "enable" ? `CodexM 서버 등록 실패 · ${message}` : message);
    } finally { setBusy(false); }
  }

  return <div className="dialog-form">
    <p>채팅 작업이 끝나면 이 기기로 알림을 보냅니다. 알림을 누르면 해당 채팅이 열립니다.</p>
    {!standalone && <p className="muted">iPhone이나 iPad에서는 홈 화면에 추가한 CodexM을 열어 알림을 켜세요.</p>}
    {!supported && standalone && <p className="muted">이 브라우저에서 웹 푸시 알림을 사용할 수 없습니다.</p>}
    {supported && !status && !error && <p role="status">알림 설정을 읽고 있습니다…</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {status && <div className="button-row">
      {status.subscribed ? <>
        <button type="button" disabled={busy} onClick={() => void change("disable")}>알림 끄기</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void change("test")}>테스트 알림</button>
      </> : <button type="button" className="primary" disabled={busy} onClick={() => void change("enable")}>이 기기에서 알림 켜기</button>}
    </div>}
  </div>;
}
