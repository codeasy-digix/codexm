import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalAuth, webAdmin } from "../server/auth.ts";

test("external tools belong to one assigned login, even on a shared chat", () => {
  const dir = mkdtempSync(join(tmpdir(), "codexm-member-tools-"));
  try {
    const auth = new LocalAuth(dir, "http://127.0.0.1:4317");
    const root = join(dir, "assigned-members");
    mkdirSync(root);
    const put = (username: string, policy: Record<string, unknown>) => {
      const member = createHash("sha256").update(username).digest("hex");
      writeFileSync(join(root, member + ".json"), JSON.stringify({
        username, algorithm: "pbkdf2-sha256", iterations: 600000, hash: "a".repeat(64), salt: "b".repeat(64),
        thread: "aaaaaaaa-bbbb-4ccc-8ddd-000000000001", workspace: "/fixture", ...policy,
      }), { mode: 0o600 });
      return member;
    };
    const other = put("other", { codex_account: "fixture" });
    const member = put("member", { codex_account: "fixture", external_tools: true });
    assert.equal(auth.assignedThread(member), auth.assignedThread(other));
    assert.equal(auth.externalTools(member), true);
    assert.equal(auth.externalTools(other), false);
    assert.equal(auth.externalTools(webAdmin), false);
    const prior = auth.credential(member);
    put("member", { codex_account: "fixture" });
    assert.equal(auth.externalTools(member), false);
    assert.notEqual(auth.credential(member), prior);
    put("member", { external_tools: true });
    assert.throws(() => auth.externalTools(member));
    put("member", { codex_account: "fixture", external_tools: "true" });
    assert.throws(() => auth.externalTools(member));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
