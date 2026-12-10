import React, { useEffect, useState } from "react";
import { call } from "../../client/data";
import type { ChatItem } from "../contracts/web";

export type WorkItemEntry = { item: ChatItem; outputDeferred?: boolean };

const asText = (value: unknown) => typeof value === "string" ? value : "";
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const field = (value: unknown, name: string) =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;

function textBlocks(value: unknown) {
  return asList(value).map(part => asText(part) || asText(field(part, "text"))).filter(Boolean).join("\n\n");
}

function displayCommand(item: ChatItem) {
  const actions = asList(item.commandActions).map(action => asText(field(action, "command"))).filter(command => command.trim());
  // Keep the original syntax for compound commands, including pipe and redirection operators.
  return actions.length === 1 ? actions[0] : asText(item.command) || actions.join("\n");
}

function detailTitle(item: ChatItem, command: string) {
  switch (item.type) {
    case "commandExecution": return command.trim().split("\n")[0].slice(0, 100) || "명령 실행";
    case "mcpToolCall": return [asText(item.server), asText(item.tool)].filter(Boolean).join(" · ") || "도구 호출";
    case "dynamicToolCall": return asText(item.tool) || "도구 호출";
    case "functionCallOutput": return asText(item.name) || "도구 출력";
    case "fileChange": return "파일 변경";
    case "reasoning": return "검토 요약";
    case "agentMessage": return "진행 안내";
    case "webSearch": return "웹 검색";
    case "plan": return "계획";
    case "contextCompaction": return "컨텍스트 압축";
    default: return item.type;
  }
}

const statuses: Record<string, string> = {
  inProgress: "실행 중", completed: "완료", failed: "실패", declined: "거절됨", interrupted: "중단됨",
};
const changeLabels: Record<string, string> = { add: "추가", update: "수정", delete: "삭제" };

function FileChanges({ changes }: { changes: unknown }) {
  const files = asList(changes).flatMap(change => {
    const path = asText(field(change, "path"));
    if (!path) return [];
    const kind = field(change, "kind");
    const type = asText(field(kind, "type"));
    return [{ path, diff: asText(field(change, "diff")), move: asText(field(kind, "movePath")),
      kind: Object.hasOwn(changeLabels, type) ? changeLabels[type] : "" }];
  });
  if (!files.length) return <p className="muted">표시할 파일 변경이 없습니다.</p>;
  return <div className="tool-files">{files.map(({ path, diff, kind, move }, index) => {
    const label = <><code>{path}{move && ` → ${move}`}</code>{kind && <small>{kind}</small>}</>;
    return diff ? <details key={`${path}:${index}`}>
      <summary>{label}</summary><pre aria-label="파일 변경 내용">{diff}</pre>
    </details> : <div key={`${path}:${index}`}>{label}</div>;
  })}</div>;
}

function WorkOutput({ item, command }: { item: ChatItem; command: string }) {
  switch (item.type) {
    case "commandExecution": {
      const output = asText(item.aggregatedOutput);
      return <>
        {command && <pre className="tool-command" aria-label="실행 명령"><code>{command}</code></pre>}
        {output ? <pre aria-label="실행 출력">{output}</pre> : <p className="muted">출력 없음</p>}
        {typeof item.exitCode === "number" && <p className="tool-exit-code">종료 코드 {item.exitCode}</p>}
      </>;
    }
    case "fileChange": return <FileChanges changes={item.changes} />;
    case "reasoning": return <p className="tool-text">{textBlocks(item.summary)}</p>;
    case "agentMessage":
    case "plan": return <p className="tool-text">{item.text}</p>;
    case "webSearch": {
      const queries = textBlocks(field(item.action, "queries")) || asText(field(item.action, "query")) || asText(item.query);
      const url = asText(field(item.action, "url"));
      const description = [queries, url].filter(Boolean).join("\n");
      return description ? <p className="tool-text">{description}</p> : null;
    }
    case "mcpToolCall":
    case "dynamicToolCall":
    case "functionCallOutput": {
      const output = textBlocks(field(item.result, "content")) || textBlocks(item.contentItems) ||
        asText(item.output) || textBlocks(item.output);
      const error = asText(field(item.error, "message")) || asText(item.error);
      return <>
        {error && <p className="inline-error">{error}</p>}
        {output ? <pre aria-label="도구 출력">{output}</pre> : !error && <p className="muted">표시할 텍스트 출력이 없습니다.</p>}
      </>;
    }
    default: return null;
  }
}

function RawWorkItem({ item }: { item: ChatItem }) {
  const [open, setOpen] = useState(false);
  return <details className="tool-raw" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>원본 JSON</summary>
    {open && <pre>{JSON.stringify(item, null, 2)}</pre>}
  </details>;
}

type WorkProps = { entry: WorkItemEntry; thread: string; turn: string; account: string };

function ExpandedWorkItem({ entry, thread, turn, account }: WorkProps) {
  const [full, setFull] = useState<ChatItem>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!entry.outputDeferred) return;
    let current = true;
    const itemId = entry.item.id;
    void call<{ data: WorkItemEntry[] }>("web.item", { thread_id: thread, turn_id: turn, item_id: itemId, account }).then(reply => {
      if (!current) return;
      const loaded = reply.data.find(row => row.item.id === itemId);
      if (!loaded) throw new Error("이 작업의 출력을 확인할 수 없습니다.");
      setFull(loaded.item);
    }).catch(reason => { if (current) setError((reason as Error).message); });
    return () => { current = false; };
  }, [entry.item.id, entry.outputDeferred, account, thread, turn]);
  const item = full ?? entry.item;
  if (error) return <p role="alert">{error}</p>;
  if (entry.outputDeferred && !full) return <p className="muted" role="status">출력을 불러오는 중…</p>;
  return <>
    <WorkOutput item={item} command={item.type === "commandExecution" ? displayCommand(item) : ""} />
    {item.type !== "reasoning" && item.type !== "agentMessage" && <RawWorkItem item={item} />}
  </>;
}

export function ChatWorkItem(props: WorkProps) {
  const [open, setOpen] = useState(false);
  const item = props.entry.item;
  const status = asText(item.status);
  const statusLabel = Object.hasOwn(statuses, status) ? statuses[status] : status;
  return <details className="tool-item" onToggle={event => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
  }}>
    <summary><span>{detailTitle(item, item.type === "commandExecution" ? displayCommand(item) : "")}</span>
      {statusLabel && <small>{statusLabel}</small>}</summary>
    {open && <div className="tool-item-body"><ExpandedWorkItem {...props} /></div>}
  </details>;
}
