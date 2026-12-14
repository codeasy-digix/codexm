import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerPDF } from "../server/answer-pdf.ts";

test("a complete PDF survives renderer teardown failure, while a partial file is rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexm-pdf-test-"));
  const browser = join(dir, "fake-renderer");
  const previous = process.env.CODEXM_PDF_BROWSER;
  process.env.CODEXM_PDF_BROWSER = browser;
  const body = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
  const complete = body + "xref\n0 2\n0000000000 65535 f\n0000000009 00000 n\n" +
    "trailer\n<< /Root 1 0 R /Size 2 >>\nstartxref\n" + Buffer.byteLength(body) + "\n%%EOF\n";
  const output = join(dir, "data.pdf");
  try {
    await writeFile(browser, [
      '#!/bin/sh',
      'for flag do',
      '  case "$flag" in --print-to-pdf=*) cat "$(dirname "$0")/data.pdf" > "${flag#*=}";; esac',
      'done',
      'exit 12',
      '',
    ].join("\n"), { mode: 0o700 });
    await writeFile(output, complete);
    assert.equal((await answerPDF("fixture")).toString(), complete);
    await writeFile(output, body);
    await assert.rejects(answerPDF("fixture"), { status: 503 });
  } finally {
    if (previous === undefined) delete process.env.CODEXM_PDF_BROWSER;
    else process.env.CODEXM_PDF_BROWSER = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
