import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { maxChatUploadBytes, type ChatUpload } from "../imports/contracts/uploads";
import { chatIdFromPath } from "../imports/contracts/web";
import type { LocalAuth } from "./auth";

function uploadName(encoded: unknown) {
  if (typeof encoded !== "string" || encoded.length > 2400) return;
  try {
    const name = decodeURIComponent(encoded).normalize("NFC")
      .replace(/[\\/\p{Cc}\p{Cf}]/gu, "_").trim();
    if (!name || name === "." || name === ".." || Buffer.byteLength(name) > 196) return;
    return name.startsWith(".") ? "file" + name : name;
  } catch { /* Malformed percent encoding. */ }
}

export async function serveUpload(req: IncomingMessage, res: ServerResponse, state: string, auth: LocalAuth,
  canAccess: (session: string, thread: string) => Promise<boolean>) {
  function finish(status: number, data: ChatUpload | { error: string }) {
    if (res.destroyed) return;
    res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return finish(405, { error: "파일을 업로드할 수 없는 요청입니다." });
  }
  const session = auth.session(req.headers.cookie);
  if (!session) return finish(401, { error: "로그인이 필요합니다." });
  const thread = chatIdFromPath(req.url?.replace(/^\/uploads\//, "/chat/") || "");
  const name = uploadName(req.headers["x-codexm-filename"]);
  if (!thread || !name || req.headers["content-type"] !== "application/octet-stream")
    return finish(400, { error: "첨부 파일이나 채팅 정보가 올바르지 않습니다." });
  if (!(await canAccess(session, thread))) return finish(404, { error: "채팅을 찾을 수 없습니다." });

  const header = req.headers["content-length"];
  const size = header === undefined ? undefined : Number(header);
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > maxChatUploadBytes))
    return finish(413, { error: "한 파일은 20 MB까지 첨부할 수 있습니다." });

  const dir = join(state, "uploads-v1", thread);
  let staging: string | undefined;
  let bytes = 0;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    staging = await mkdtemp(join(dir, ".upload-"));
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        bytes += chunk.length;
        if (bytes > maxChatUploadBytes) next(new Error("upload too large"));
        else next(null, chunk);
      },
    });
    await pipeline(req, limit, createWriteStream(join(staging, name), { flags: "wx", mode: 0o600 }),
      { signal: AbortSignal.timeout(120_000) });
    if (size !== undefined && bytes !== size) return finish(400, { error: "파일이 끝까지 도착하지 않았습니다." });
    if (auth.session(req.headers.cookie) !== session) return finish(401, { error: "로그인이 필요합니다." });
    const id = randomBytes(16).toString("hex");
    await rename(staging, join(dir, id));
    staging = undefined;
    finish(201, { id, name, size: bytes });
  } catch {
    finish(bytes > maxChatUploadBytes ? 413 : 503, {
      error: bytes > maxChatUploadBytes ? "한 파일은 20 MB까지 첨부할 수 있습니다." : "첨부 파일을 저장하지 못했습니다.",
    });
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
