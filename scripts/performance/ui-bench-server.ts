// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalFetch:off globalTimers:off preferSchemaOverJson:off - Standalone launcher for a throwaway benchmark server.
//
// Runs the real server on a home made by seed-ui-home.ts, with the scripted agent as its only
// model, no credentials and no way out to the network. Ctrl-C stops it.
//
//   node scripts/performance/ui-bench-server.ts <seeded-folder> <port> [--mac]
//   --mac also exposes the Mac settings. Leave the next two ports unused.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { sandboxNetworkSource } from "../../apps/server/src/preview/QaSandboxHost.ts";

const [target, port] = process.argv.slice(2);
if (!target || !port) throw new Error("Usage: ui-bench-server.ts <seeded-folder> <port>");
const directory = NodePath.resolve(target);
const base = NodePath.join(directory, "base");
if (!NodeFS.existsSync(NodePath.join(directory, "projects/project-0"))) {
  throw new Error(`${directory} was not made by seed-ui-home.ts.`);
}
NodeFS.writeFileSync(
  NodePath.join(directory, "network.mjs"),
  sandboxNetworkSource(Number(port), Number(port)),
);
const serverDirectory = NodePath.resolve(import.meta.dirname, "../../apps/server");
// Nothing is inherited: no credentials, provider homes, tokens or NODE_OPTIONS.
const env = {
  PATH: `${NodePath.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin`,
  HOME: NodePath.join(directory, "home"),
  TMPDIR: directory,
  LANG: "en_US.UTF-8",
  T3CODE_QA_SANDBOX: "ui-bench",
  T3CODE_QA_FIXTURE: "1",
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_PORT: port,
  NODE_OPTIONS: `--import=${NodePath.join(directory, "network.mjs")}`,
};
const startedAt = Date.now();
const server = NodeChildProcess.spawn(
  process.execPath,
  ["src/bin.ts", "--base-dir", base, "--host", "127.0.0.1", "--port", port, "--no-browser"],
  { cwd: serverDirectory, env, stdio: "inherit" },
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.kill(signal));
}
server.on("exit", (code) => process.exit(code ?? 0));

for (;;) {
  const ready = await fetch(`http://127.0.0.1:${port}/api/auth/session`).then(
    (response) => response.status < 500,
    () => false,
  );
  if (ready) break;
  await new Promise((resolve) => setTimeout(resolve, 200));
}
const pairing = NodeChildProcess.execFileSync(
  process.execPath,
  ["src/bin.ts", "auth", "pairing", "create", "--base-dir", base, "--ttl", "12h", "--json"],
  { cwd: serverDirectory, env, encoding: "utf8" },
);
// The benchmark reads its one-time sign-in from here.
NodeFS.writeFileSync(NodePath.join(directory, "pairing.json"), pairing, { mode: 0o600 });
console.log(`bench server ready on ${port} after ${Date.now() - startedAt} ms`);
