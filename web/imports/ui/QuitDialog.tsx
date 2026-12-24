import React, { useEffect, useRef, useState } from "react";
import { call } from "../../client/data";
import { Modal } from "./Modal";

export type QuitTarget = "gui" | "codexm";
type Preview = { confirmation: string } & (
  { application: string } | { total: number; active: number; drafts: number; skipped: number }
);
type ReleaseResult = { released: number; unverified: number };

export function QuitDialog({ target, online, onClose, onStopped }: {
  target: QuitTarget;
  online: boolean;
  onClose: () => void;
  onStopped: (message: string, incomplete?: boolean) => void;
}) {
  const gui = target === "gui";
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancel.current?.focus();
    let open = true;
    void call<Preview>(gui ? "web.guiQuitPreview" : "web.codexmQuitPreview").then(result => {
      if (open) setPreview(result);
    }).catch(reason => {
      if (open) setError((reason as Error).message);
    });
    return () => { open = false; };
  }, [gui]);

  async function confirm() {
    if (!online || !preview?.confirmation || sending.current) return;
    sending.current = true;
    setBusy(true);
    setPreview(undefined);
    const params = { confirmation: preview.confirmation };
    try {
      if (gui) {
        await call("web.guiQuit", params, crypto.randomUUID());
        onStopped("Codex GUI를 종료했습니다. 채팅과 계정을 선택해 작업을 이어갈 수 있습니다.");
      } else {
        const { released, unverified } = await call<ReleaseResult>("web.codexmQuit", params, crypto.randomUUID());
        const skipped = "skipped" in preview ? preview.skipped : 0;
        const message = `CodexM 채팅 연결 ${released}개를 해제했습니다.`;
        const remaining = unverified + skipped;
        onStopped(remaining ? `${message} ${remaining}개는 해제를 확인할 수 없습니다. 연결 관리에서 다시 확인해 주세요.` : message, remaining > 0);
      }
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <Modal title={gui ? "Codex GUI 전체 종료" : "CodexM 전체 연결 해제"} onClose={() => { if (!sending.current) onClose(); }}>
    <div className="dialog-form">
      {gui ? <p>이 Mac의 Codex GUI에서 진행 중인 모든 작업이 중단됩니다.</p> :
        <p>모든 사용자의 CodexM 웹 작업을 중단하고 해당 대기열을 일시중지합니다. 채팅 기록과 대기 입력은 보존됩니다. GUI, 외부 CLI, 터미널과 웹 서비스는 계속 실행됩니다.</p>}
      {preview && ("application" in preview ? <p>종료할 앱 {preview.application}</p> : <div>
        <strong>{preview.total ? `해제할 연결 ${preview.total}개 · 진행 중인 작업 ${preview.active}개` : "해제할 CodexM 연결이 없습니다."}</strong>
        {preview.drafts > 0 && <p>아직 저장되지 않은 새 채팅 {preview.drafts}개는 유지합니다.</p>}
        {preview.skipped > 0 && <p>소유권 또는 대기 입력을 확인해야 하는 연결 {preview.skipped}개는 제외했습니다.</p>}
      </div>)}
      {error ? <p role="alert" className="inline-error">{error}</p> :
        busy ? <p role="status">{gui ? "GUI 종료를 확인하고 있습니다…" : "채팅 연결을 해제하고 있습니다…"}</p> :
        !preview && <p role="status">{gui ? "실행 중인 Codex GUI를 확인하고 있습니다…" : "CodexM 연결을 확인하고 있습니다…"}</p>}
      <div className="button-row">
        <button type="button" ref={cancel} onClick={onClose} disabled={busy}>취소</button>
        <button type="button" className="danger-button" disabled={!online || !preview?.confirmation || busy}
          onClick={() => void confirm()}>{gui ? "GUI 전체 종료" : "CodexM 전체 연결 해제"}</button>
      </div>
    </div>
  </Modal>;
}
