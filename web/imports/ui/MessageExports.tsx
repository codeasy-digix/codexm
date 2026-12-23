import React, { useEffect, useState } from "react";

export async function downloadConversation(thread: string, title: string, signal: AbortSignal) {
  const response = await fetch("/auth/chat-markdown", {
    method: "POST", credentials: "same-origin", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ thread }),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/markdown"))
    throw new Error("전체 대화를 내려받지 못했습니다.");
  const blob = await response.blob();
  const name = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, " ").slice(0, 80).trim().replace(/\.+$/, "");
  if (!signal.aborted) saveFile(blob, (name || "CodexM") + "-전체대화.md");
}

function saveFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const exportLabels = {
  answer: { name: "답변", markdown: "답변 Markdown 다운로드", pdf: "답변 PDF 다운로드", copy: "답변 Markdown 복사" },
  question: { name: "질문", markdown: "질문 Markdown 다운로드", pdf: "질문 PDF 다운로드", copy: "질문 Markdown 복사" },
};

export function MessageExports({ thread, id, title, text, kind }: {
  thread: string; id: string; title: string; text: string; kind: keyof typeof exportLabels;
}) {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const name = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, " ").slice(0, 80).trim().replace(/\.+$/, "");
  const labels = exportLabels[kind];
  const basename = name ? name + (kind === "question" ? "-질문" : "") : `CodexM ${labels.name}`;
  const suffix = id.slice(-8).replace(/[^A-Za-z0-9_-]/g, "");
  const filename = suffix ? `${basename}-${suffix}` : basename;
  useEffect(() => {
    if (copyStatus !== "copied") return;
    const reset = window.setTimeout(() => setCopyStatus("idle"), 2000);
    return () => window.clearTimeout(reset);
  }, [copyStatus]);

  async function copyMarkdown() {
    setCopyStatus("idle");
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }

  async function downloadPDF() {
    setExporting(true);
    setError("");
    try {
      const result = await fetch("/auth/answer-pdf", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ thread, text }),
      });
      if (!result.ok) {
        const detail = await result.json().catch(() => null);
        throw new Error(typeof detail?.error === "string" ? detail.error : "PDF를 저장할 수 없습니다.");
      }
      if (result.headers.get("Content-Type") !== "application/pdf") throw new Error("PDF를 저장할 수 없습니다.");
      saveFile(await result.blob(), filename + ".pdf");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "PDF를 저장할 수 없습니다.");
    } finally { setExporting(false); }
  }
  return <div className="message-exports">
    <button type="button" aria-label={labels.markdown} title={labels.markdown}
      onClick={() => saveFile(new Blob([text], { type: "text/markdown;charset=utf-8" }), filename + ".md")}>
      <span aria-hidden="true">↓</span> MD
    </button>
    <button type="button" aria-label={labels.pdf} title={labels.pdf} disabled={exporting}
      onClick={() => void downloadPDF()}>
      <span aria-hidden="true">↓</span> {exporting ? "PDF 생성 중…" : "PDF"}
    </button>
    <button type="button" aria-label={labels.copy} title={labels.copy}
      onClick={() => void copyMarkdown()}>
      {copyStatus === "copied" ? "복사 완료" : "MD 복사"}
    </button>
    <span className="sr-only" role="status">{copyStatus === "copied" ? `${labels.name} Markdown을 복사했습니다.` : ""}</span>
    {copyStatus === "failed" && <span role="alert">클립보드에 복사하지 못했습니다.</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
