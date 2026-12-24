import assert from "node:assert/strict";
import test from "node:test";
import { fixtureEnvironment } from "./browser-environment.ts";

test("browser jobs leave inherited web and database targets behind, including on relaunch", () => {
  const fixture = { HOME: "/fixture", PATH: "/bin", CODEXM_WEB_TEST_MODE: "members", CODEXM_NATIVE_RUNTIME: "/fixture/runtime" };
  const parent = { ...fixture, MONGO_URL: "inherited", MONGO_OPLOG_URL: "inherited", METEOR_SETTINGS: "inherited",
    DDP_DEFAULT_CONNECTION_URL: "inherited", ROOT_URL: "inherited", CODEXM_WEB_STATE: "inherited",
    CODEXM_CONFIG: "inherited", CODEXM_BINARY: "inherited", CODEXM_WEB_ONLY: "1", CODEXM_WEB_PASSWORD: "inherited",
    CODEXM_WEB_TERMINAL_PTY: "inherited" };
  const child = fixtureEnvironment(parent);
  assert.deepEqual(child, fixture);
  assert.deepEqual(fixtureEnvironment({ ...child, MONGO_URL: "reinjected" }), fixture);
  assert.equal(parent.MONGO_URL, "inherited");
});
