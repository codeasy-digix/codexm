import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { LoginError } from "./auth";

const run = promisify(execFile);
export const maxAnswerBytes = 1024 * 1024;
let rendering = false;

const components: Components = {
  img: ({ alt }) => createElement("span", null, alt?.trim() ? `[이미지 · ${alt}]` : "[이미지]"),
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? createElement("a", { href }, children)
    : createElement("span", null, children),
};

async function chromePath() {
  const configured = process.env.CODEXM_PDF_BROWSER;
  const paths = configured ? [configured] : process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const path of paths) {
    if (isAbsolute(path) && await access(path, constants.X_OK).then(() => true, () => false)) return path;
  }
  throw new LoginError("PDF 변환에 사용할 Chrome 또는 Chromium을 서버에서 찾을 수 없습니다.", 503);
}

export async function answerPDF(text: string) {
  if (!text.trim() || Buffer.byteLength(text) > maxAnswerBytes)
    throw new LoginError("PDF로 저장할 수 있는 메시지 크기를 초과했습니다.", 413);
  if (rendering) throw new LoginError("다른 PDF를 만들고 있습니다. 잠시 후 다시 눌러 주세요.", 429);
  rendering = true;
  let directory: string | undefined;
  try {
    const browser = await chromePath();
    directory = await mkdtemp(join(tmpdir(), "codexm-answer-"));
    const source = join(directory, "answer.html");
    const output = join(directory, "answer.pdf");
    const markup = renderToStaticMarkup(createElement(Markdown, {
      children: text, skipHtml: true, remarkPlugins: [remarkGfm], components,
    }));
    await writeFile(source, `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><title>CodexM</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
@page { size: A4; margin: 16mm 17mm; }
body { margin: 0; color: #202124; font: 11pt/1.6 system-ui, "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif;
  overflow-wrap: anywhere; }
h1, h2, h3, h4 { break-after: avoid; line-height: 1.3; }
p, ul, ol, blockquote, pre, table { margin: 0 0 12pt; }
a { color: #214e8c; }
blockquote { padding-left: 10pt; border-left: 2pt solid #ccc; }
pre { background: #f4f4f4; padding: 8pt; white-space: pre-wrap; }
code { font: 0.88em ui-monospace, monospace; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 1px solid #c5c5c5; padding: 3pt 5pt; }
th { background: #f4f4f4; text-align: left; }
tr { break-inside: avoid; }
thead { display: table-header-group; }
</style></head><body><main>${markup}</main></body></html>`, { mode: 0o600 });
    // Chromium on macOS can write a complete PDF and then fail during teardown.
    // The unique output file is authoritative only after its trailer is checked.
    await run(browser, [
      "--headless", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--disable-background-networking", "--disable-component-update", "--no-pdf-header-footer",
      `--user-data-dir=${join(directory, "profile")}`, `--print-to-pdf=${output}`, pathToFileURL(source).href,
    ], { cwd: directory, env: { HOME: directory, TMPDIR: directory, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
      timeout: 35_000, maxBuffer: 512 * 1024 }).catch(() => {});
    const info = await stat(output);
    if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error("invalid PDF size");
    const pdf = await readFile(output);
    if (pdf.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error("invalid PDF header");
    const trailer = /(?:^|[\r\n])startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdf.subarray(-1024).toString("latin1"));
    const xref = Number(trailer?.[1]);
    if (!(xref > 0 && xref < pdf.length) || !/^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(pdf.toString("ascii", xref, xref + 36)))
      throw new Error("incomplete PDF trailer");
    return pdf;
  } catch (error) {
    if (error instanceof LoginError) throw error;
    throw new LoginError("PDF 파일을 만들지 못했습니다.", 503);
  } finally {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { rendering = false; }
  }
}
