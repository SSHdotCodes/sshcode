// @effect-diagnostics nodeBuiltinImport:off -- local stdio protocols run under a fresh home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as DateTime from "effect/DateTime";
import { vibeSessionLaunch } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import type { HarnessTool } from "./InstalledHarness.ts";
import { object } from "./NativePreferences.ts";

export type ProbeKind = HarnessTool | "antigravity" | "qwenCode" | "miniMax";
const acpArgs: Partial<Record<ProbeKind, string[]>> = {
  devin: ["acp", "--process-model", "in-process"],
  agy: ["acp"],
  antigravity: ["acp"],
  kimiCode: ["acp"],
  hermes: ["acp"],
  grokUnified: ["agent", "stdio"],
  opencode: ["acp"],
  "opencode-ai": ["acp"],
  vibePython: [],
  muse: ["acp"],
  "@minimax-ai/code-acp": ["acp"],
  miniMax: ["acp"],
  qwenCode: ["--acp"],
  "@qwen-code/qwen-code": ["--acp"],
};

export function handshake(kind: ProbeKind) {
  if (kind === "@anthropic-ai/claude-code")
    return {
      args: [
        "--print",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--setting-sources",
        "",
      ],
      input: { type: "control_request", request_id: "check", request: { subtype: "initialize" } },
      accepts: (v: Record<string, unknown>) =>
        v.type === "control_response" &&
        object(v.response).request_id === "check" &&
        object(v.response).subtype === "success",
    };
  if (kind === "stepCode" || kind === "@earendil-works/pi-coding-agent")
    return {
      args: [
        "--mode",
        "rpc",
        "--no-session",
        ...(kind === "stepCode"
          ? [
              "--no-extensions",
              "--no-skills",
              "--no-prompt-templates",
              "--no-context-files",
              "--no-update-check",
              "--no-approve",
              "--no-tools",
            ]
          : []),
      ],
      input: { type: "get_state", id: "check" },
      accepts: (v: Record<string, unknown>) =>
        v.type === "response" &&
        v.id === "check" &&
        v.command === "get_state" &&
        v.success === true &&
        !!v.data,
    };
  const codex = kind === "@openai/codex";
  const args = codex ? ["app-server"] : acpArgs[kind];
  if (!args) throw new Error("No safe startup check.");
  const clientInfo = { name: "sshcode", version: "1.0.0" };
  return {
    args,
    input: {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: codex
        ? { clientInfo, capabilities: {} }
        : { clientInfo, protocolVersion: 1, clientCapabilities: {} },
    },
    accepts: (v: Record<string, unknown>) =>
      v.id === 1 &&
      !v.error &&
      (codex
        ? typeof object(v.result).userAgent === "string"
        : object(v.result).protocolVersion === 1),
  };
}

const HOME_PREFIX = "sshcode-handshake-";
/** Well past the 35 seconds a check may take. */
const LEFTOVER_MS = 10 * 60_000;

/** A helper the probe started can outlive it and write its home back after we removed it. */
async function removeLeftoverHomes(root: string) {
  const names = await NodeFSP.readdir(root).catch(() => []);
  for (const name of names.filter((entry) => entry.startsWith(HOME_PREFIX))) {
    const path = NodePath.join(root, name);
    const stat = await NodeFSP.lstat(path).catch(() => null);
    if (
      stat?.isDirectory() &&
      DateTime.toEpochMillis(DateTime.nowUnsafe()) - stat.mtimeMs > LEFTOVER_MS
    )
      await NodeFSP.rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Never send a prompt. Ignore unrelated notifications, noise, provider output
 * and stderr. Limit bytes as well as time, including when a probe spawns helpers. */
export async function verifyStartup(
  kind: ProbeKind,
  executable: string,
  signal: AbortSignal,
  hermesOwner?: string,
  machine?: "Mac" | "Remote",
) {
  const spec = handshake(kind);
  await removeLeftoverHomes(NodeOS.tmpdir());
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), HOME_PREFIX));
  try {
    let hermesTools = {};
    if (kind === "hermes" && hermesOwner) {
      // Hermes locates dependency records by checkout. A new profile has no
      // records. Link only its install metadata, never its user configuration.
      // Today's launcher does this itself; an earlier one or Hermes's own does not.
      const installs = NodePath.join(hermesOwner, "installs");
      const dest = NodePath.join(home, ".hermes/installs");
      await NodeFSP.mkdir(dest, { recursive: true, mode: 0o700 });
      for (const entry of await NodeFSP.readdir(installs, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[a-f0-9]{16}$/.test(entry.name))
          await NodeFSP.symlink(
            NodePath.join(installs, entry.name),
            NodePath.join(dest, entry.name),
          );
      }
      // With a record in this home, Hermes would download its Python and tools into it too.
      const tools = NodePath.join(hermesOwner, "tools");
      if (await NodeFSP.stat(NodePath.join(tools, "facts.json")).catch(() => null))
        hermesTools = { HERMES_RUNTIME_DIR: tools };
    }
    // Step refreshes its online catalogs even on an empty --no-session
    // probe. Keep the post-install handshake independent of those servers.
    // This environment belongs only to the ephemeral check, never a chat.
    const offline =
      kind === "stepCode"
        ? {
            CI: "1",
            STEPCODE_DISABLE_PI_SERVICES: "1",
            PI_SKIP_VERSION_CHECK: "1",
            HTTPS_PROXY: "http://127.0.0.1:1",
            HTTP_PROXY: "http://127.0.0.1:1",
            NO_PROXY: "localhost,127.0.0.1,::1",
            NODE_USE_ENV_PROXY: "1",
          }
        : {};
    const env = {
      ...offline,
      ...hermesTools,
      HOME: home,
      TMPDIR: home,
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin",
      TERM: "dumb",
      LANG: machine === "Mac" ? "en_US.UTF-8" : "C.UTF-8",
      DISABLE_AUTOUPDATER: "1",
      STEPCODE_DISABLE_TELEMETRY: "1",
      STEPCODE_DISABLE_UPDATE_CHECK: "1",
      MUSE_NO_AUTO_UPDATE: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      NO_COLOR: "1",
    };
    // An incompatible Vibe release must fail verification before the next
    // chat needs its session-only config API.
    const launcher =
      kind === "vibePython"
        ? vibeSessionLaunch(
            await NodeFSP.realpath(executable),
            await NodeFSP.readFile(executable, "utf8"),
            spec.args,
          )
        : { command: executable, args: spec.args };
    signal = AbortSignal.any([signal, AbortSignal.timeout(35000)]);
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const proc = NodeChildProcess.spawn(launcher.command, launcher.args, {
        stdio: ["pipe", "pipe", "ignore"],
        cwd: home,
        env,
        detached: true,
      });
      let buffer = "",
        size = 0,
        done = false;
      const stop = (success: boolean) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", abort);
        if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
          try {
            process.kill(-proc.pid, "SIGKILL");
          } catch {
            /* exited */
          }
        }
        if (success) resolve();
        else reject(new Error("Harness handshake failed."));
      };
      const abort = () => stop(false);
      signal.addEventListener("abort", abort, { once: true });
      proc.on("error", abort);
      proc.on("close", abort);
      proc.stdout.on("error", abort);
      proc.stdin.on("error", abort);
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        size += chunk.length;
        if (size > 1024 * 1024) return abort();
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          try {
            if (spec.accepts(object(JSON.parse(raw)))) return stop(true);
          } catch {
            /* not a reply */
          }
        }
      });
      proc.stdin.write(JSON.stringify(spec.input) + "\n");
    });
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 2 });
  }
}
