import React, { useEffect, useState } from "react";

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

export function AnswerDownloads({ thread, turn, title, text }: {
  thread: string; turn: string; title: string; text: string;
}) {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const name = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, " ").slice(0, 80).trim().replace(/\.+$/, "");
  const filename = `${name || "CodexM 답변"}-${turn.slice(-8)}`;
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
  return <div className="answer-downloads">
    <button type="button" aria-label="답변 Markdown 다운로드" title="답변 Markdown 다운로드"
      onClick={() => saveFile(new Blob([text], { type: "text/markdown;charset=utf-8" }), filename + ".md")}>
      <span aria-hidden="true">↓</span> MD
    </button>
    <button type="button" aria-label="답변 PDF 다운로드" title="답변 PDF 다운로드" disabled={exporting}
      onClick={() => void downloadPDF()}>
      <span aria-hidden="true">↓</span> {exporting ? "PDF 생성 중…" : "PDF"}
    </button>
    <button type="button" aria-label="답변 Markdown 복사" title="답변 Markdown 복사"
      onClick={() => void copyMarkdown()}>
      {copyStatus === "copied" ? "복사 완료" : "MD 복사"}
    </button>
    <span className="sr-only" role="status">{copyStatus === "copied" ? "답변 Markdown을 복사했습니다." : ""}</span>
    {copyStatus === "failed" && <span role="alert">클립보드에 복사하지 못했습니다.</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
