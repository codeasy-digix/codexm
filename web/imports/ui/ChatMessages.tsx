import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import type { Link, Parent, Root, RootContent, Text } from "mdast";
import remarkGfm from "remark-gfm";
import { call, connectionAvailable, method } from "../../client/data";
import { artifactURL, attributedTurnItems, defaultMemberColor, orderTurnItems, type ChatArtifact,
  type ChatItem, type ChatTurn, type MemberAppearance, type MemberAuthor, type RelayedInput } from "../contracts/web";
import { FileLink, MediaPreview } from "./ChatFiles";
import { ChatWorkItem, type WorkItemEntry } from "./ChatWorkItem";
import { MessageExports } from "./MessageExports";

const markdownComponents: Components = {
  table({ node: _node, ...props }) {
    return <div className="markdown-table-scroll" role="region" aria-label="채팅 표" tabIndex={0}>
      <table {...props} />
    </div>;
  },
  th({ node: _node, ...props }) {
    return <th scope="col" {...props} />;
  },
};

export function inputText(content?: Array<{type: string; text?: string}>) {
  return (content || []).map(part => part.text || (part.type === "image" || part.type === "localImage" ? "[이미지 첨부]" :
    ["audio", "localAudio", "file", "localFile", "video", "localVideo"].includes(part.type) ? "[파일 첨부]" : "")).filter(Boolean).join("\n");
}

function displayNativeInput(text: string) {
  if (!/&#(?:x20|32);/i.test(text)) return text;
  let fence = "";
  return text.replace(/^[^\r\n]+/gm, line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && (!fence || marker[1].startsWith(fence) && !marker[2].trim())) {
      fence = fence ? "" : marker[1];
      return line;
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return line;
    // The desktop editor can store trailing spaces as numeric entities.
    return line.replace(/(?<!\\)(?:&#(?:x20|32);)+(?=[ \t]*$)/i, spaces => spaces.replace(/&#(?:x20|32);/gi, " "));
  });
}

type WorkPage = { data: WorkItemEntry[]; nextCursor?: string | null; cursor?: string };

type WorkProps = { thread: string; turn: ChatTurn; account: string; active: boolean };

function WorkPageView({ thread, turn, account, active }: WorkProps) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const [page, setPage] = useState<WorkPage>();
  const following = useRef(true);
  const nextPage = useRef<{ cursor?: string; next?: string | null }>(undefined);
  const previouslyActive = useRef(active);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false, reading = false;
    const read = async () => {
      if (reading || !connectionAvailable()) return;
      reading = true;
      try {
        const result = await call<WorkPage>("web.items", { thread_id: thread, turn_id: turn.id, account, cursor });
        if (!cancelled) {
          nextPage.current = { cursor, next: result.nextCursor };
          setPage({ ...result, cursor });
          setError("");
        }
      } catch (e) { if (!cancelled) setError((e as Error).message); }
      finally { reading = false; }
    };
    const refreshPage = (follow: boolean) => {
      if (document.hidden || reading || !connectionAvailable()) return;
      const tail = nextPage.current;
      if (follow && following.current && tail?.cursor === cursor && tail?.next && !cursors.includes(tail.next)) {
        setCursors(list => [...list, tail.next!]);
      } else void read();
    };
    // Follow new work while the accordion is open. Looking back through its
    // pages disables following without retaining old command output.
    const visible = () => refreshPage(active);
    if (previouslyActive.current && !active) refreshPage(true);
    else void read();
    previouslyActive.current = active;
    const timer = active ? setInterval(visible, 2500) : undefined;
    document.addEventListener("visibilitychange", visible);
    return () => { cancelled = true; clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [thread, turn.id, account, cursor, cursors, active]);

  const current = page?.cursor === cursor ? page : undefined;
  const displayed = new Set(turn.items.filter(item => item.type === "agentMessage" && item.text).map(item => item.id));
  const details = current?.data.filter(({ item }) => item.type !== "userMessage" &&
    (item.type !== "reasoning" || (Array.isArray(item.summary) && item.summary.some(part => typeof part === "string" && part.trim()))) &&
    (item.type !== "agentMessage" || (item.phase === "commentary" && !displayed.has(item.id))));
  return <>
    {error && <p role="alert">{error}</p>}
    {details?.map(entry => <ChatWorkItem key={entry.item.id} entry={entry} thread={thread} turn={turn.id} account={account} />)}
    {details && !details.length && <p className="muted">별도 작업 과정이 없습니다.</p>}
    {!current && !error && <p role="status">작업 과정을 불러오는 중…</p>}
    {cursors.length > 0 && <button className="text-button" onClick={() => { following.current = false; setCursors(list => list.slice(0, -1)); }}>이전 과정</button>}
    {current?.nextCursor && <button className="text-button" onClick={() => { following.current = true; setCursors(list => [...list, current.nextCursor!]); }}>과정 더 보기</button>}
  </>;
}

function TurnDetails({ thread, turn, account, external, current }: {
  thread: string; turn: ChatTurn; account: string; external?: boolean; current: boolean;
}) {
  const [open, setOpen] = useState(false);
  const active = current || turn.status === "inProgress";
  return <details className="turn-details" onToggle={event => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
  }}>
    <summary>작업 과정 <span>{active ? "진행 중" : turn.status === "interrupted" ? (external ? "원래 창에서 상태 확인" : "중단됨") : "보기"}</span></summary>
    {open && <WorkPageView key={account} thread={thread} turn={turn} account={account} active={active} />}
  </details>;
}

type MemberLabel = { author: MemberAuthor; color: string; thread: string; admin: boolean };

function memberStyle(member?: MemberLabel): React.CSSProperties | undefined {
  return member ? { "--member-color": member.color } as React.CSSProperties : undefined;
}

function MemberBadge({ author, color, thread, admin }: MemberLabel) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const label = `${author.name} 말풍선 색상`;
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    setError("");
    try {
      await method("codexm.setMemberColor", [thread, author.id, draft]);
      setDraft(undefined);
    } catch {
      setError("색상을 저장하지 못했습니다.");
    } finally { setSaving(false); }
  }
  return <div className="member-message-footer">
    <small className="member-author">({author.name}계정)</small>
    {admin && <>
      <button type="button" className="member-color-button" aria-label={`${label} 변경`}
        aria-expanded={draft !== undefined} title={`${label} 변경`} disabled={saving}
        onClick={() => { setDraft(draft === undefined ? color : undefined); setError(""); }} />
      {draft !== undefined && <form className="member-color-editor" onSubmit={save}>
        <input aria-label={label} type="color" value={draft} disabled={saving} onChange={e => setDraft(e.currentTarget.value)} />
        <button type="submit" disabled={saving}>저장</button>
        {error && <small role="alert">{error}</small>}
      </form>}
    </>}
  </div>;
}

const messageDateTime = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const fullMessageTime = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "medium", hourCycle: "h23" });

function MessageTime({ at }: { at?: number | null }) {
  if (!at || at < 0) return null;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  return <time className="message-time" dateTime={date.toISOString()} title={fullMessageTime.format(date)}>{messageDateTime.format(date)}</time>;
}

function UserMessage({ thread, id, title, text, at, attachments, member }: {
  thread: string; id: string; title: string; text: string; at?: number | null; attachments?: React.ReactNode[]; member?: MemberLabel;
}) {
  const content = <>{(text || !attachments?.length) && <p>{text}</p>}{attachments}</>;
  return <div className={`user-message${attachments?.length && !member ? " attached-message" : ""}`}>
    <span className="sr-only">{member ? "사용자 질문" : "나"}</span>
    {member ? <div className="member-message member-question" style={memberStyle(member)}>
      {content}
      <MemberBadge {...member} />
    </div> : content}
    {(at || text.trim()) && <div className="user-message-footer">
      {text.trim() && <MessageExports thread={thread} id={id} title={title} text={text} kind="question" />}
      <MessageTime at={at} />
    </div>}
  </div>;
}

function messageFiles(thread: string, cwd: string, files: ChatArtifact[], refs: Map<string, string>) {
  const byID = new Map(files.map(file => [file.id, file]));
  const paths = new Map(files.map(file => [file.source + ":" + file.path, file]));
  const links = new Map(files.map(file => [artifactURL(thread, file.id), file]));
  const find = (value: unknown) => {
    if (typeof value !== "string") return;
    const exact = refs.get(value) || refs.get(value.trim());
    if (exact) return byID.get(exact);
    let path = value.replace(/^file:\/\/(?:localhost)?(?=\/)|^sandbox:(?=\/(?!\/))/i, "").replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(path)) return;
    try { path = decodeURIComponent(path); } catch { /* This can be a literal filesystem path. */ }
    const decoded = refs.get(path);
    if (decoded) return byID.get(decoded);
    const marker = "/visualizations/";
    const parts = path.slice(path.lastIndexOf(marker) + marker.length).split("/");
    if (path.includes(marker) && parts[3] === thread) return paths.get("visualization:" + parts.join("/"));
    const generated = `/generated_images/${thread}/`;
    if (path.includes(generated)) return paths.get("generated:" + thread + "/" + path.split(generated).at(-1));
    const root = cwd.replace(/\/+$/, "") + "/";
    if (path.startsWith("/")) {
      if (!path.startsWith(root)) return;
      path = path.slice(root.length);
    }
    return paths.get("workspace:" + path.replace(/^(?:\.\/)+/, ""));
  };
  const urlTransform = (url: string) => {
    if (links.has(url)) return url;
    const file = find(url);
    if (file) return artifactURL(thread, file.id);
    if (/^(?:\/(?!\/)|file:|sandbox:|\.\.?\/|~\/)/i.test(url) ||
        !url.startsWith("//") && /^[^:#?]+\.[a-z0-9]{1,16}(?:#L\d+)?$/i.test(url)) return "";
    return defaultUrlTransform(url);
  };
  const components: Components = {
    ...markdownComponents,
    a({ node: _node, href, children, ...props }) {
      const file = href ? links.get(href) : undefined;
      return file ? <FileLink thread={thread} file={file} label={children} preview /> :
        href ? <a href={href} {...props}>{children}</a> : <span>{children}</span>;
    },
    img({ src, alt }) {
      const file = typeof src === "string" ? links.get(src) : undefined;
      if (file) return <FileLink thread={thread} file={file} alt={alt} preview />;
      if (typeof src === "string" && src) return <MediaPreview src={src} alt={alt ?? ""} />;
      return <span>{alt}</span>;
    },
  };
  return { find, byID, components, urlTransform, thread };
}

const fileTextPath = /(^|[\s<(])((?:(?:file:\/\/(?:localhost)?|sandbox:)?\/|[~.]\/)[^\s<>'"`\])]+\.[A-Za-z0-9]{1,16}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)(?=$|[\s.,;>)\]])/g;

function linkifyFilePaths(root: Root, media: ReturnType<typeof messageFiles>) {
  function link(node: Link["children"][number], value: string): Link | undefined {
    const file = media.find(value);
    if (file) return { type: "link", url: artifactURL(media.thread, file.id), children: [node] };
  }
  function textLinks(node: Text): RootContent[] {
    const parts: RootContent[] = [];
    let offset = 0;
    for (const match of node.value.matchAll(fileTextPath)) {
      const [, prefix, value] = match;
      const item = link({ type: "text", value }, value);
      if (!item) continue;
      const start = match.index + prefix.length;
      if (start > offset) parts.push({ type: "text", value: node.value.slice(offset, start) });
      parts.push(item);
      offset = start + value.length;
    }
    if (parts.length === 0) return [node];
    if (offset < node.value.length) parts.push({ type: "text", value: node.value.slice(offset) });
    return parts;
  }
  function visit(node: Parent) {
    node.children = node.children.flatMap<RootContent>(child => {
      if (child.type === "text") return textLinks(child);
      if (child.type === "inlineCode") return [link(child, child.value) ?? child];
      if ("children" in child && child.type !== "link" && child.type !== "linkReference") visit(child);
      return [child];
    });
  }
  visit(root);
}

const MarkdownBody = memo(function MarkdownBody({ body, media }: { body: string; media: ReturnType<typeof messageFiles> }) {
  const fileLinks = useMemo(() => () => (tree: Root) => linkifyFilePaths(tree, media), [media]);
  const text = body.replace(/visualize([^\r\n]*?)/g, (_marker, payload) => {
    try {
      const file = media.find(JSON.parse(payload)?.path);
      if (file) return "[" + file.name.replace(/[\\\[\]]/g, "\\$&") + "](" + artifactURL(media.thread, file.id) + ")";
    } catch { /* Leave unavailable file references readable. */ }
    return "생성 파일 · 채팅 메뉴에서 확인";
  });
  return <Markdown remarkPlugins={[remarkGfm, fileLinks]} components={media.components} urlTransform={media.urlTransform}>{text}</Markdown>;
});

// Rich text (notably tables) can need hundreds of DOM nodes per kilobyte.
const richThreshold = 2048;
const textPageSize = 32 * 1024;
function textPageEnd(text: string, start: number) {
  let end = Math.min(text.length, start + textPageSize);
  if (end === text.length) return end;
  const paragraph = text.lastIndexOf("\n\n", end - 2);
  const line = paragraph > start + textPageSize / 2 ? paragraph + 2 : text.lastIndexOf("\n", end - 1) + 1;
  if (line > start + textPageSize / 2) return line;
  if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return end;
}

function RichMessage({ body, media }: { body: string; media: ReturnType<typeof messageFiles> }) {
  const box = useRef<HTMLDivElement>(null);
  const measured = useRef(0);
  const [onScreen, setOnScreen] = useState(false);
  const [starts, setStarts] = useState<number[]>([0]);
  const start = starts.at(-1)! < body.length ? starts.at(-1)! : 0;
  const end = textPageEnd(body, start);
  const estimate = useMemo(() => {
    const part = body.slice(start, end);
    let lines = 1;
    for (let i = 0; i < part.length; i++) if (part.charCodeAt(i) === 10) lines++;
    return Math.max(42, 24 * Math.max(lines, Math.ceil(part.length / 80)));
  }, [body, start, end]);
  useLayoutEffect(() => {
    const node = box.current!;
    const root = node.closest(".message-scroll");
    if (!root || typeof IntersectionObserver === "undefined") { setOnScreen(true); return; }
    let nearby = true;
    const update = () => {
      const playing = Array.from(node.querySelectorAll("video")).some(video => !video.paused && !video.ended);
      setOnScreen(nearby || playing || node.contains(document.activeElement));
    };
    const observer = new IntersectionObserver(([entry]) => {
      nearby = entry.isIntersecting;
      update();
    }, { root, rootMargin: "700px 0px" });
    observer.observe(node);
    node.addEventListener("pause", update, true);
    node.addEventListener("ended", update, true);
    return () => {
      observer.disconnect();
      node.removeEventListener("pause", update, true);
      node.removeEventListener("ended", update, true);
    };
  }, []);
  useLayoutEffect(() => {
    const node = box.current;
    if (!onScreen || !node) return;
    const measure = () => { measured.current = node.getBoundingClientRect().height; };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [onScreen, body, start]);
  return <div className="rich-message" ref={box}
    style={onScreen ? undefined : { height: measured.current || estimate }}>
    {!onScreen && <span className="sr-only">{body.slice(start, end)}</span>}
    {onScreen && <>
      <MarkdownBody body={start === 0 && end === body.length ? body : body.slice(start, end)} media={media} />
      {(start > 0 || end < body.length) && <nav className="history-pages" aria-label="긴 메시지 페이지">
        {start > 0 && <button onClick={() => setStarts(offsets => offsets.slice(0, -1))}>메시지 앞부분</button>}
        {end < body.length && <button onClick={() => setStarts(offsets => [...offsets, end])}>메시지 뒷부분</button>}
      </nav>}
    </>}
  </div>;
}

const MessageMarkdown = memo(function MessageMarkdown(props: { body: string; media: ReturnType<typeof messageFiles> }) {
  return props.body.length >= richThreshold ? <RichMessage {...props} /> : <MarkdownBody {...props} />;
});

export function ChatMessages({thread,title,turns,account,external,liveTurnId,relayedInputs,hasOlder,pastPage,cwd,files,refs,appearance,admin}:{
  thread:string;title:string;turns:ChatTurn[];account:string;external?:boolean;liveTurnId?:string;
  relayedInputs?:RelayedInput[] | null;hasOlder:boolean;pastPage?:boolean;cwd:string;files:ChatArtifact[];refs:Map<string, string>;
  appearance: MemberAppearance; admin: boolean;
}) {
  const media = useMemo(() => messageFiles(thread, cwd, files, refs), [thread, cwd, files, refs]);
  const relayedByTurn = new Map<string, RelayedInput[]>();
  const after: RelayedInput[] = [];
  const newestFirst = [...turns].reverse();
  for (const input of relayedInputs ?? []) {
    const sent = Math.floor(input.sentAt / 1000);
    const accepted = Math.floor(input.acceptedAt / 1000);
    const observed = turns.find(turn => turn.id === input.observedTurnId);
    if (!observed && pastPage && turns.at(-1)?.completedAt != null && sent > turns.at(-1)!.completedAt!) continue;
    if (!observed && hasOlder && turns[0]?.startedAt != null && sent < turns[0].startedAt) continue;
    // The GUI acknowledgement identifies the chat. If the turn changed
    // during delivery, use its native time range to place the message.
    const turn = observed && (input.afterItemId || observed.completedAt == null || observed.completedAt >= accepted) ? observed :
      newestFirst.find(turn => turn.startedAt != null && turn.startedAt <= accepted &&
        (turn.completedAt == null || turn.completedAt >= sent)) ?? observed ??
        turns.find(turn => turn.startedAt != null && turn.startedAt > accepted);
    if (turn) {
      const messages = relayedByTurn.get(turn.id) ?? [];
      messages.push(input);
      relayedByTurn.set(turn.id, messages);
    } else if (!pastPage) {
      after.push(input);
    }
  }
  return <div className="turns">{turns.map(turn => <MessageTurn key={turn.id} turn={turn} thread={thread} title={title}
    account={account} external={external} current={turn.id === liveTurnId} media={media} inputs={relayedByTurn.get(turn.id)}
    appearance={appearance} admin={admin} />)}
    {after.map(input => <UserMessage key={input.id} thread={thread} id={input.id} title={title} text={input.text} at={input.sentAt} />)}</div>;
}

const emptyInputs: RelayedInput[] = [];
const MessageTurn = memo(function MessageTurn({ turn, thread, title, account, external, current, media, inputs = emptyInputs, appearance, admin }: {
  turn: ChatTurn; thread: string; title: string; account: string; external?: boolean; current: boolean;
  media: ReturnType<typeof messageFiles>; inputs?: RelayedInput[];
  appearance: MemberAppearance; admin: boolean;
}) {
    const [firstItem, setFirstItem] = useState<string>();
    const native = turn.items.filter(item => item.type === "userMessage" || item.type === "fileOutput" || item.type === "contextCompaction" ||
      item.type === "exitedReviewMode" || (item.type === "agentMessage" || item.type === "plan") && item.text);
    const inputAfter = { ...turn.inputAfter };
    const extra = inputs.map((input): ChatItem => {
      if (input.afterItemId && input.observedTurnId === turn.id) {
        inputAfter[input.id] = { itemId: input.afterItemId, at: input.acceptedAt };
      }
      return { id: input.id, type: "userMessage", startedAtMs: input.sentAt, content: [{ type: "text", text: input.text }] };
    });
    const firstReply = native.findIndex(item => item.type !== "userMessage");
    const insertInputs = firstReply < 0 ? native.length : firstReply;
    const messages = orderTurnItems(extra.length ? [...native.slice(0, insertInputs), ...extra, ...native.slice(insertInputs)] : native, inputAfter);
    const firstResult = messages.findIndex(item => item.type !== "userMessage" && item.phase !== "commentary");
    const detailsAt = firstResult < 0 ? messages.length : firstResult;
    const linked = new Set(Object.values(turn.fileRefs ?? {}));
    const attributed = attributedTurnItems(messages, appearance.legacy);
    const render = ({ item, author }: typeof attributed[number]) => {
      const member = author && { author, color: appearance.colors[author.id] ?? defaultMemberColor, thread, admin };
      const at = item.startedAtMs || item.completedAtMs || inputAfter[item.id]?.at;
      if (item.type === "userMessage") {
        const attachments = new Map<number, React.ReactNode>();
        for (const [index, part] of (item.content ?? []).entries()) {
          const file = part.artifactId ? media.byID.get(part.artifactId) : media.find(part.path);
          if (file) attachments.set(index, <FileLink key={index} thread={thread} file={file} preview />);
          else if (part.type === "image" && part.url?.startsWith("https://")) {
            attachments.set(index, <a key={index} className="chat-file-link" href={part.url} target="_blank" rel="noreferrer">
              <MediaPreview src={part.url} alt="이미지 첨부" />
            </a>);
          }
        }
        const content = attachments.size ? item.content?.filter((_part, i) => !attachments.has(i)) : item.content;
        const text = displayNativeInput(inputText(content));
        return <UserMessage key={item.id} thread={thread} id={item.id} title={title} text={text} at={at}
          attachments={attachments.size ? [...attachments.values()] : undefined} member={member} />;
      }
      if (item.type === "contextCompaction") {
        return <p className="assistant-message muted" key={item.id}>{turn.status === "completed" ? "컨텍스트를 압축했습니다." :
          turn.status === "inProgress" ? "컨텍스트를 압축하고 있습니다…" : "컨텍스트 압축 작업"}</p>;
      }
      if (item.type === "fileOutput") {
        const ids = item.artifactIds ?? [];
        const output = ids.filter(id => !linked.has(id)).flatMap(id => media.byID.get(id) ?? []);
        if (ids.length && !output.length && ids.every(id => linked.has(id))) return null;
        return <div className={`assistant-message file-output${member ? " member-message" : ""}`} style={memberStyle(member)} key={item.id}>{output.length
          ? output.map(file => <FileLink key={file.id} thread={thread} file={file} preview />)
          : <small className="muted">첨부 파일 · 원본을 확인할 수 없습니다.</small>}
          {member && <MemberBadge {...member} />}
          <MessageTime at={at} />
        </div>;
      }
      const label = item.type === "plan" ? "계획" : item.type === "exitedReviewMode" ? "리뷰 결과" : "";
      const body = typeof item.review === "string" ? item.review : item.text || "";
      if (!body) return null;
      const classes = `assistant-message markdown${item.streaming ? " live-message" : ""}${item.phase === "commentary" ? " commentary-message" : ""}${member ? " member-message" : ""}`;
      return <div className={classes} style={memberStyle(member)} key={item.id}>
        {label && <strong className="chat-command-result">{label}</strong>}
        <MessageMarkdown body={body} media={media} />
        {member && <MemberBadge {...member} />}
        <MessageTime at={at} />
      </div>;
    };
    const limit = 24;
    const lastStart = Math.max(0, messages.length - limit);
    const savedStart = firstItem ? messages.findIndex(item => item.id === firstItem) : -1;
    const start = savedStart < 0 ? lastStart : Math.min(savedStart, lastStart);
    const end = Math.min(start + limit, messages.length);
    const answer = turn.status === "completed" && !current && end === messages.length
      ? native.filter(item => !item.streaming && item.phase !== "commentary" &&
          (item.type === "agentMessage" || item.type === "exitedReviewMode"))
        .map(item => typeof item.review === "string" ? item.review : item.text ?? "")
        .filter(text => text.trim()).join("\n\n")
      : "";
    return <article className="turn" data-turn-id={turn.id}>
      {start > 0 && <button className="text-button" onClick={() => setFirstItem(messages[Math.max(0, start - limit)].id)}>이 작업의 이전 메시지</button>}
      {attributed.slice(start, Math.min(detailsAt, end)).map(render)}
      {detailsAt >= start && (detailsAt < end || end === messages.length) && <TurnDetails thread={thread} turn={turn} account={account} external={external} current={current} />}
      {attributed.slice(Math.max(detailsAt, start), end).map(render)}
      {answer && <MessageExports thread={thread} id={turn.id} title={title} text={answer} kind="answer" />}
      {end < messages.length && <button className="text-button" onClick={() => setFirstItem(end >= lastStart ? undefined : messages[end].id)}>이 작업의 다음 메시지</button>}
      {turn.error&&<p role="alert" className="inline-error">{turn.error.message}</p>}
    </article>;
});
