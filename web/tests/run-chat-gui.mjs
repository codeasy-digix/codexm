// Run from an owned development job, e.g. a named default/codexm tmux window.
// The runtime, model, conversations and service registration are all isolated.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, writeFile, open, lstat, realpath, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { fixtureEnvironment } from "./browser-environment.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = dirname(root);
const mode = process.env.CODEXM_WEB_TEST_MODE;
const quota = mode === "quota";
const members = mode === "members";
const webOnly = mode === "web-only" || mode === "workspace" || mode === "catalog" || mode === "terminal" || mode === "memory" || quota || members;
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!["--binary", "--runtime", "--bundle", "--output", "--mongod"].includes(args[i]) || !args[i + 1])
    throw new Error("usage: node tests/run-chat-gui.mjs --binary ABS --runtime ABS --bundle ABS --mongod ABS [--output ABS]");
  options[args[i].slice(2)] = args[i + 1];
}
for (const key of ["binary", "runtime", "bundle", "mongod"])
  if (!isAbsolute(options[key] || "")) throw new Error(`${key} must be an absolute path`);
if (!process.version.startsWith("v24.")) throw new Error("use the web's Node 24 runtime");
const output = options.output || await mkdtemp(join(tmpdir(), "codexm-web-check-"));
if (!isAbsolute(output) || !relative(source, output).startsWith(".."))
  throw new Error("use a private output directory outside the source checkout");
await mkdir(output, { recursive: true, mode: 0o700 });
const fixtureDir = await mkdtemp(join(output, "fixture-"));
const log = await open(join(output, "check.log"), "a", 0o600);
let fixture, fixtureExit, manifest;
let mongo, mongoDirectory;
let foreground;
const children = new Set();
function run(program, argv, env = process.env, cwd = source, input) {
  const child = spawn(program, argv, { env: fixtureEnvironment(env), cwd, stdio: [input === undefined ? "ignore" : "pipe", log.fd, log.fd] });
  children.add(child);
  const done = new Promise((ok, fail) => {
    child.once("error", fail);
    child.once("exit", (code, signal) => {
      children.delete(child);
      code === 0 ? ok() : fail(new Error(`${program} exited ${code ?? signal}; inspect ${join(output, "check.log")}`));
    });
  });
  done.catch(() => {}); // The fixture is awaited during cleanup.
  if (input !== undefined) {
    child.stdin.on("error", () => {}); // The subprocess exit records a failed login setup.
    child.stdin.end(input + "\n");
  }
  return { child, done };
}
async function waitFile(path) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(path, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      if (fixture.exitCode !== null) throw new Error("fixture exited before readiness");
      await new Promise(ok => setTimeout(ok, 100));
    }
  }
  throw new Error("fixture readiness timed out");
}
async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const port = server.address().port;
  await new Promise(ok => server.close(ok));
  return port > 65532 ? freePort() : port;
}
const signals = () => { for (const child of children) child.kill("SIGTERM"); };
process.once("SIGINT", signals);
process.once("SIGTERM", signals);
try {
  const fixtureTest = quota ? "^TestWebQuotaBrowserFixture$" : "^TestWebChatBrowserFixture$";
  const started = run("go", ["test", "./internal/nativecli", "-run", fixtureTest, "-count=1", "-timeout=47m", "-v"], {
    ...process.env, CODEXM_GUI_CONTROL_TEST: "1", CODEXM_NATIVE_RUNTIME: options.runtime,
    CODEXM_WEB_BROWSER_FIXTURE: fixtureDir,
  });
  fixture = started.child; fixtureExit = started.done;
  manifest = await waitFile(join(fixtureDir, "fixture.json"));
  const env = { ...process.env, HOME: manifest.home, PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
  {
    // Short private socket path also works when the Go fixture uses a long temp directory.
    mongoDirectory = await realpath(await mkdtemp("/tmp/codexm-mongo-"));
    const database = join(mongoDirectory, "db"), socket = join(mongoDirectory, "mongodb.sock");
    await mkdir(database, { mode: 0o700 });
    mongo = run(options.mongod, [
      "--dbpath", database, "--bind_ip", socket, "--port", "0", "--unixSocketPrefix", mongoDirectory,
      "--wiredTigerCacheSizeGB", "0.25", "--setParameter", "diagnosticDataCollectionEnabled=false",
    ]);
    let listening = false;
    for (let i = 0; !listening && i < 150 && mongo.child.exitCode === null; i++) {
      listening = await lstat(socket).then(file => file.isSocket(), () => false);
      if (!listening) await new Promise(ok => setTimeout(ok, 100));
    }
    if (!listening) throw new Error("isolated MongoDB socket did not become ready");
    await mkdir(manifest.state, { mode: 0o700, recursive: true });
    await symlink(mongoDirectory, join(manifest.state, "history-cache"), "dir");
    const client = new MongoClient("mongodb://" + encodeURIComponent(socket) + "/codexm", { directConnection: true });
    try {
      const pages = client.db().collection("history_pages_v1");
      await pages.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      await pages.insertOne({ _id: "older-cache-fixture", expiresAt: new Date(Date.now() + 86_400_000) });
    } finally {
      await client.close();
    }
  }
  if (!quota) {
    const nativeConfig = join(manifest.home, "shared", "config.toml");
    const settings = await readFile(nativeConfig, "utf8");
    if (!settings.includes("env_key='CODEXM_GUI_FIXTURE_KEY'")) throw new Error("unrecognized synthetic model configuration");
    const browserSettings = settings.replace("env_key='CODEXM_GUI_FIXTURE_KEY'", "http_headers={Authorization='Bearer fixture-browser'}");
    await writeFile(nativeConfig, browserSettings, { mode: 0o600 });
    if (members) {
      const memberHome = join(manifest.state, "member-runtime", "first-browser-login");
      await mkdir(memberHome, { recursive: true, mode: 0o700 });
      await writeFile(join(memberHome, "config.toml"), browserSettings, { mode: 0o600 });
    }
  }
  if (members) {
    const loginFile = process.env.CODEXM_WEB_MEMBER_FIXTURE;
    if (!isAbsolute(loginFile || "") || ((await lstat(loginFile)).mode & 0o077) !== 0)
      throw new Error("a private member credential fixture is required");
    const logins = JSON.parse(await readFile(loginFile, "utf8"));
    for (const role of ["primary", "member", ...(logins.assigned ? ["assigned"] : [])]) {
      const login = logins[role];
      if (typeof login?.username !== "string" || typeof login?.password !== "string")
        throw new Error("invalid member credential fixture");
      await run(options.binary, ["--config", manifest.config, "web", "user", "--username", login.username,
        "--password-stdin", ...(role !== "primary" ? ["--member"] : []),
        ...(role === "assigned" ? ["--thread", manifest.catchup, "--codex-account", "first-browser-login"] : [])], env, source, login.password).done;
    }
  }
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const serviceArgs = ["--config", manifest.config, "web", ...(webOnly ? ["serve", "--web-only"] : []),
    "--bundle", options.bundle, "--port", String(port), "--no-open"];
  const service = run(options.binary, serviceArgs, env);
  if (webOnly) foreground = service;
  else await service.done;
  // The launcher may return "Building" before the service finishes starting.
  let webReady = false;
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    webReady = await fetch(url + "/auth/mode", { signal: AbortSignal.timeout(2000) })
      .then(response => response.ok, () => false);
    if (webReady) break;
    await new Promise(ok => setTimeout(ok, 500));
  }
  if (!webReady) throw new Error("isolated web service did not become ready");
  const suite = members ? "tests/members.spec.ts" : quota ? "tests/quota.spec.ts" : mode === "workspace" ? "tests/workspace.spec.ts" :
    mode === "memory" ? "tests/memory.spec.ts" : mode === "catalog" ? "tests/catalog-sync.spec.ts" : mode === "terminal" ? "tests/terminal.spec.ts" :
    webOnly ? "tests/web-only.spec.ts" : "tests/chat-gui.spec.ts";
  await run(process.execPath, [join(root, "node_modules/@playwright/test/cli.js"), "test", suite, "--output", join(output, "test-results")], {
    ...process.env, CODEXM_CHAT_GUI_FIXTURE: fixtureDir, CODEXM_CHAT_GUI_BINARY: options.binary,
    CODEXM_WEB_TEST_URL: url, CODEXM_WEB_TEST_MONGO: "1",
  }, root).done;
  // Verify Meteor Accounts used the fixture socket as well as the history cache.
  const accountDB = new MongoClient("mongodb://" + encodeURIComponent(join(mongoDirectory, "mongodb.sock")) +
    "/codexm_web_accounts", { directConnection: true });
  try {
    if (!await accountDB.db().collection("users").findOne({ codexmManaged: true }, { projection: { _id: 1 } }))
      throw new Error("No test login in the isolated Meteor Accounts database");
  } finally {
    await accountDB.close();
  }
  console.log(`Chat web checks passed. Private artifacts: ${fixtureDir}`);
} finally {
  try {
    if (manifest) {
      const env = { ...process.env, HOME: manifest.home };
      if (foreground) {
        if (foreground.child.exitCode === null) foreground.child.kill("SIGTERM");
        await foreground.done;
      } else {
        await run(options.binary, ["--config", manifest.config, "web", "uninstall"], env).done;
      }
    }
    if (fixture) await writeFile(join(fixtureDir, "stop-fixture"), "isolated web checks finished");
    if (fixtureExit) await fixtureExit;
  } finally {
    if (mongo && mongo.child.exitCode === null) mongo.child.kill("SIGTERM");
    if (mongo) await mongo.done.catch(() => {});
    if (mongoDirectory) await rm(mongoDirectory, { recursive: true, force: true });
    await log.close();
    process.removeListener("SIGINT", signals);
    process.removeListener("SIGTERM", signals);
  }
}
