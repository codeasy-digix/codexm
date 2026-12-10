import React, { useEffect, useMemo, useRef, useState } from "react";
import { call } from "../../client/data";
import { artifactPreview, artifactURL, type ChatArtifact, type ChatTurn } from "../contracts/web";
import { Modal } from "./Modal";

const emptyFiles: ChatArtifact[] = [];
const emptyRefs = new Map<string, string>();

export function useChatFiles(ready: boolean, online: boolean, thread: string, turns: ChatTurn[] | undefined, open: boolean) {
  const [listing, setListing] = useState<{ thread: string; files: ChatArtifact[] }>();
  const [result, setResult] = useState<{ thread: string; error?: string }>();
  const attempt = useRef(0);
  const signature = useMemo(() => {
    for (let i = (turns?.length ?? 0) - 1; i >= 0; i--) {
      const turn = turns![i];
      if (turn.artifacts?.length || turn.items.some(item => item.type === "fileOutput")) {
        return `${turn.id}:${turn.artifacts?.length ?? 0}`;
      }
    }
  }, [turns]);
  const listed = listing?.thread === thread ? listing.files : undefined;
  const { files, refs } = useMemo(() => {
    if (!ready) return { files: emptyFiles, refs: emptyRefs };
    const byID = new Map<string, ChatArtifact>();
    const refs = new Map<string, string>();
    for (const turn of turns ?? []) {
      for (const file of turn.artifacts ?? []) byID.set(file.id, file);
      for (const [path, id] of Object.entries(turn.fileRefs ?? {})) refs.set(path, id);
    }
    for (const file of listed ?? []) byID.set(file.id, file);
    return { files: byID.size ? [...byID.values()] : emptyFiles, refs: refs.size ? refs : emptyRefs };
  }, [ready, turns, listed]);

  function save(id: string, files: ChatArtifact[]) {
    setListing({ thread: id, files });
  }

  useEffect(() => {
    setListing(previous => ready && previous?.thread === thread ? previous : undefined);
    if (!ready) { setResult(undefined); return; }
    if (!online || !thread || (!open && !signature)) return;
    const token = ++attempt.current;
    setResult(undefined);
    void call<ChatArtifact[]>("web.artifacts", { thread_id: thread }).then(files => {
      if (attempt.current !== token) return;
      save(thread, files);
      setResult({ thread });
    }).catch(error => {
      if (attempt.current === token) setResult({ thread, error: (error as Error).message });
    });
    return () => { attempt.current++; };
  }, [ready, online, thread, open, signature]);

  return {
    files, refs,
    loading: open && online && result?.thread !== thread,
    error: result?.thread === thread ? result.error : undefined,
    registered(files: ChatArtifact[]) {
      attempt.current++;
      save(thread, files);
      setResult({ thread });
    },
  };
}

// Keep the link and its layout while releasing an off-screen media element.
export function MediaPreview({ src, alt, video = false }: { src: string; alt: string; video?: boolean }) {
  const holder = useRef<HTMLSpanElement>(null);
  const size = useRef<{ width: number; height: number }>(undefined);
  const position = useRef(0);
  const [near, setNear] = useState(false);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const node = holder.current!;
    const root = node.closest(".message-scroll");
    if (!root || typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) {
        const media = node.querySelector("video");
        if (media) position.current = media.currentTime;
        const rect = node.getBoundingClientRect();
        if (rect.width && rect.height) size.current = { width: rect.width, height: rect.height };
      }
      setNear(entry.isIntersecting);
    }, { root, rootMargin: "700px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const mounted = near || playing;
  return <span className="media-preview" ref={holder} style={mounted ? undefined : size.current ?? { minHeight: 24, minWidth: 24 }}>
    {mounted && (video ? <video controls playsInline preload="metadata" src={src} aria-label={alt}
      onLoadedMetadata={e => { if (position.current) e.currentTarget.currentTime = position.current; }}
      onPlay={() => setPlaying(true)} onPause={e => { position.current = e.currentTarget.currentTime; setPlaying(false); }}
      onEnded={() => { position.current = 0; setPlaying(false); }} /> :
      <img src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" />)}
  </span>;
}

export function FileLink({ thread, file, preview = false, label, alt }: {
  thread: string; file: ChatArtifact; preview?: boolean; label?: React.ReactNode; alt?: string;
}) {
  const href = artifactURL(thread, file.id);
  const kind = preview && artifactPreview(file.mime);
  const link = <a className="chat-file-link" href={href} download={file.name}>
    {kind === "image" && <MediaPreview key={file.version} src={href} alt={alt || file.name} />}
    <span>{label || file.name}</span>
  </a>;
  if (kind !== "video") return link;
  return <span className="chat-file-video">
    <MediaPreview key={file.version} video src={href} alt={alt || file.name} />
    {link}
  </span>;
}

export function ChatFiles({ thread, files, loading, error: loadError, onRegistered, onClose }: {
  thread: string; files: ChatArtifact[]; loading: boolean; error?: string;
  onRegistered?(files: ChatArtifact[]): void; onClose(): void;
}) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function register(event: React.FormEvent) {
    event.preventDefault();
    if (!onRegistered || busy || !path.trim()) return;
    setBusy(true);
    setError("");
    try {
      const updated = await call<ChatArtifact[]>("web.artifactRegister", { thread_id: thread, file_path: path }, crypto.randomUUID());
      onRegistered(updated);
      setPath("");
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  return <Modal title="채팅 파일" onClose={() => { if (!busy) onClose(); }}>
    {files.length ? <ul className="chat-files">
      {files.map(file => <li key={file.id}>
        <FileLink thread={thread} file={file} />
        <small>{file.source === "workspace" ? file.path : file.source === "attachment" ? "첨부 파일" : "Codex 생성"}</small>
      </li>)}
    </ul> : loading ? <p role="status">파일을 찾는 중…</p> : loadError ? null : <p className="muted">등록된 파일이 없습니다.</p>}
    {loadError && <p role="alert" className="inline-error">{loadError}</p>}
    {onRegistered ? <form className="dialog-form" onSubmit={event => void register(event)}>
      <label>작업 폴더 기준 파일 경로
        <input value={path} onChange={event => setPath(event.target.value)} placeholder="예: output/report.html" maxLength={4096} required />
      </label>
      {error && <p role="alert" className="inline-error">{error}</p>}
      <div className="button-row">
        <button type="button" disabled={busy} onClick={onClose}>닫기</button>
        <button className="primary" disabled={busy || !path.trim()}>{busy ? "등록 중…" : "파일 등록"}</button>
      </div>
    </form> : <div className="button-row"><button type="button" onClick={onClose}>닫기</button></div>}
  </Modal>;
}
