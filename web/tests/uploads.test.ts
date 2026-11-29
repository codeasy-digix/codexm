import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { maxChatUploadBytes } from "../imports/contracts/uploads";
import { LocalAuth } from "../server/auth";
import { serveUpload } from "../server/uploads";

test("uploads stream only from authenticated same-origin requests into a private chat directory", async () => {
  const state = await mkdtemp(join(tmpdir(), "codexm-upload-test-"));
  let auth: LocalAuth;
  const server = createServer((req, res) => {
    if (!auth.validRequest(req.headers.host, req.headers.origin, true)) {
      res.writeHead(403).end();
      return;
    }
    void serveUpload(req, res, state, auth, async () => true);
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    auth = new LocalAuth(state, origin);
    const cookie = "codexm_session=" + auth.exchange((await readFile(join(state, "access"), "utf8")).trim(), "test");
    const id = "01234567-89ab-cdef-0123-456789abcdef";
    const headers = { Origin: origin, "Content-Type": "application/octet-stream",
      "X-CodexM-Filename": encodeURIComponent("../회의 메모.txt") };
    const url = origin + "/uploads/" + id;
    async function post(fields: Record<string, string>, body = Buffer.from("test attachment")) {
      const response = await fetch(url, { method: "POST", headers: fields, body });
      return { status: response.status, data: await response.json().catch(() => undefined) };
    }
    assert.equal((await post(headers)).status, 401);
    assert.equal((await post({ ...headers, Cookie: cookie, Origin: "https://other.example" })).status, 403);
    assert.equal((await post({ ...headers, Cookie: cookie }, Buffer.alloc(maxChatUploadBytes + 1))).status, 413);
    const creating = await post({ ...headers, Cookie: cookie });
    assert.equal(creating.status, 201);
    assert.deepEqual(creating.data, { id: creating.data.id, name: "file.._회의 메모.txt", size: 15 });
    assert.match(creating.data.id, /^[0-9a-f]{32}$/);
    const dir = join(state, "uploads-v1", id);
    assert.deepEqual(await readdir(dir), [creating.data.id]);
    const file = join(dir, creating.data.id, creating.data.name);
    assert.equal(await readFile(file, "utf8"), "test attachment");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(state, { recursive: true, force: true });
  }
});
