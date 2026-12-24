import React, { useState } from "react";
import { logout } from "../../client/data";
import { Accounts } from "./Accounts";
import { ChatDefaultsSettings } from "./ChatDefaultsSettings";
import { Modal } from "./Modal";
import { NotificationSettings } from "./NotificationSettings";
import { QuitDialog, type QuitTarget } from "./QuitDialog";
import { ShortcutSettings } from "./ShortcutSettings";
import type { Theme } from "./theme";

const sections = { appearance: "화면", chats: "전체 채팅", notifications: "알림", shortcuts: "단축키", accounts: "계정 관리", connections: "연결 관리" } as const;
type Section = keyof typeof sections;

export function WorkspaceSettings({ admin, assigned, theme, onTheme, thread, accounts, chatDefaults, shortcuts, onClose,
  online, guiQuitAvailable, onStopped }: {
  admin: boolean;
  online: boolean;
  guiQuitAvailable: boolean;
  onStopped: React.ComponentProps<typeof QuitDialog>["onStopped"];
  assigned?: boolean;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  thread?: string;
  accounts: React.ComponentProps<typeof Accounts>["accounts"];
  chatDefaults: Omit<React.ComponentProps<typeof ChatDefaultsSettings>, "admin" | "accounts">;
  shortcuts: Omit<React.ComponentProps<typeof ShortcutSettings>, "onClose">;
  onClose: () => void;
}) {
  const [section, setSection] = useState<Section>("appearance");
  const [error, setError] = useState("");
  const [signedOut, setSignedOut] = useState(false);
  const [quit, setQuit] = useState<QuitTarget>();
  if (admin && quit) return <QuitDialog target={quit} online={online} onClose={() => setQuit(undefined)} onStopped={onStopped} />;
  return <Modal title="설정" onClose={onClose} className="workspace-settings">
    <nav className="settings-nav" aria-label="설정 메뉴">
      {(Object.keys(sections) as Section[]).filter(key => (admin || (key !== "notifications" && key !== "connections")) && (!assigned || key !== "chats")).map(key =>
        <button type="button" key={key} aria-pressed={section === key} onClick={() => setSection(key)}>
          {!admin && key === "accounts" ? "로그인" : sections[key]}
        </button>)}
    </nav>
    <div className="settings-panel">
      {section === "appearance" && <label>테마<select value={theme} onChange={event => onTheme(event.target.value as Theme)}>
        <option value="system">시스템 설정</option><option value="light">라이트 모드</option><option value="dark">다크 모드</option>
      </select></label>}
      {section === "chats" && <ChatDefaultsSettings admin={admin} accounts={accounts} {...chatDefaults} />}
      {section === "notifications" && <NotificationSettings thread={thread} />}
      {admin && section === "connections" && <div className="settings-connections">
        {guiQuitAvailable && <div>
          <p>이 Mac의 Codex 데스크톱 앱을 닫고 GUI 작업을 모두 중단합니다.</p>
          <button type="button" disabled={!online} onClick={() => setQuit("gui")}>GUI 종료</button>
        </div>}
        <div>
          <p>모든 계정의 CodexM 웹 채팅 연결을 해제합니다. 웹 서비스는 계속 실행됩니다.</p>
          <button type="button" disabled={!online} onClick={() => setQuit("codexm")}>CodexM 종료</button>
        </div>
        {!online && <p role="status">서버에 다시 연결되면 사용할 수 있습니다.</p>}
      </div>}
      {section === "shortcuts" && <ShortcutSettings {...shortcuts} onSave={bindings => {
        shortcuts.onSave(bindings);
        onClose();
      }} onClose={() => setSection("appearance")} />}
      {section === "accounts" && <>
        {admin && <Accounts accounts={accounts} online={online} />}
        <div className="settings-session">
          <button type="button" disabled={signedOut} onClick={async () => {
            setSignedOut(true);
            setError("");
            try { await logout(); onClose(); }
            catch (reason) { setError((reason as Error).message); setSignedOut(false); }
          }}>로그아웃</button>
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      </>}
    </div>
  </Modal>;
}
