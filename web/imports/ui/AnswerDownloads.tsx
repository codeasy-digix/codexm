import React, { useState } from "react";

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
  const name = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, " ").slice(0, 80).trim().replace(/\.+$/, "");
  const filename = `${name || "CodexM 답변"}-${turn.slice(-8)}`;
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
    {error && <span role="alert">{error}</span>}
  </div>;
}
