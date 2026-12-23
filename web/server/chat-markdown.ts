import type { ServerResponse } from "node:http";
import { open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { chatTitle, type ChatThread, type MemberAppearance } from "../imports/contracts/web";
import { transcriptPages, turnMarkdown, type Page } from "./conversation";

// The source pages arrive newest first. Spool only rendered Markdown in an
// anonymous private file, then stream the pages in reverse without retaining
// the entire conversation or leaving an export in the public file registry.
export async function downloadMarkdown(res: ServerResponse, thread: ChatThread, origin: string,
  read: (cursor: string) => Promise<Page>, legacy: MemberAppearance["legacy"], permitted: () => Promise<boolean>) {
  const filename = join(tmpdir(), "codexm-md-" + randomUUID());
  const spool = await open(filename, "wx+", 0o600);
  try {
    await unlink(filename);
    const chunks: { offset: number; length: number }[] = [];
    let offset = 0;
    for await (const { turns, relayedByTurn, after } of transcriptPages(read, () => res.destroyed)) {
      const page = turns.map(turn => turnMarkdown(thread.id, origin, turn, relayedByTurn.get(turn.id), legacy)).join("") +
        after.map(input => "## 사용자\n\n" + input.text + "\n\n").join("");
      const length = Buffer.byteLength(page);
      await spool.writeFile(page);
      chunks.push({ offset, length });
      offset += length;
    }
    if (res.destroyed) return;
    if (!await permitted()) throw new Error("access changed");
    const title = chatTitle(thread).replace(/[\r\n]/g, " ");
    const header = "# " + title + "\n\n";
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="conversation.md"');
    res.setHeader("Content-Length", Buffer.byteLength(header) + offset);
    async function* output() {
      yield header;
      for (const chunk of chunks.reverse()) {
        if (res.destroyed || !await permitted()) throw new Error("access changed");
        for (let i = 0; i < chunk.length;) {
          const buffer = Buffer.allocUnsafe(Math.min(65536, chunk.length - i));
          const { bytesRead } = await spool.read(buffer, 0, buffer.length, chunk.offset + i);
          if (!bytesRead) throw new Error("incomplete Markdown");
          yield buffer.subarray(0, bytesRead);
          i += bytesRead;
        }
      }
    }
    await pipeline(output(), res);
  } finally {
    await spool.close();
  }
}
