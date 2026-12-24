// A tmux server started by the web worker can retain its production environment.
// Let the host derive MongoDB from the test state's private socket on every launch.
export function fixtureEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const key of [
    "MONGO_URL", "MONGO_OPLOG_URL", "METEOR_SETTINGS", "DDP_DEFAULT_CONNECTION_URL",
    "ROOT_URL", "CODEXM_WEB_STATE", "CODEXM_WEB_PASSWORD", "CODEXM_CONFIG", "CODEXM_BINARY",
    "CODEXM_WEB_TERMINAL_PTY", "CODEXM_WEB_ONLY",
  ]) delete env[key];
  return env;
}
