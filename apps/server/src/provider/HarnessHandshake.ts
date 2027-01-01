// @effect-diagnostics nodeBuiltinImport:off -- local stdio protocols run under a fresh home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeTimersPromises from "node:timers/promises";
import * as DateTime from "effect/DateTime";
import { classifyProviderFailure } from "@t3tools/provider-core/server/failure";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { vibeSessionLaunch } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { HarnessTimeoutError, lastWords, outOfProcesses } from "./HarnessRollout.ts";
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

/** Not signed in is as far as a check without the owner's accounts can get. */
const SIGN_IN =
  /\b(?:(?:please|must|need to|to continue,?|run) (?:[\w-]+ )?(?:sign|log)[ -]?in|(?:sign|log)[ -]?in (?:first|to)|no (?:valid )?credentials?\b|(?:api[ _-]?key|credentials?) (?:is |are )?(?:required|not (?:set|found|configured)))\b/iu;

/**
 * Why a program that starts can't open a chat, or null when it can. A release with a missing part,
 * such as MiniMax without its database module, says hello like a whole one and fails every chat.
 */
function sessionProblem(kind: ProbeKind, answer: Record<string, unknown>) {
  const codex = kind === "@openai/codex";
  if (!answer.error) {
    const result = object(answer.result);
    const id = codex ? object(result.thread).id : result.sessionId;
    return typeof id === "string" && id.trim() ? null : "It didn't open a chat.";
  }
  const { code, message, data } = object(answer.error);
  const details = typeof data === "string" ? data : object(data).details;
  const said = [message, details].filter((text) => typeof text === "string" && text !== "");
  // Only ACP reserves this code for authentication. Codex uses it for other failures too.
  // A missing module like auth.js or a broken credentials database is a startup failure.
  const text = said.join(" ");
  if (
    (!codex && code === -32000) ||
    classifyProviderFailure(text, null) === "authentication_error" ||
    SIGN_IN.test(text)
  )
    return null;
  return "It can't open a chat: " + (said.at(-1) ?? "no reason given");
}

export function handshake(kind: ProbeKind, home = "/") {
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
      answers: (v: Record<string, unknown>) =>
        v.type === "control_response" && object(v.response).request_id === "check",
      accepts: (v: Record<string, unknown>) => object(v.response).subtype === "success",
      refusal: (v: Record<string, unknown>) => object(v.response).error,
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
      answers: (v: Record<string, unknown>) => v.type === "response" && v.id === "check",
      accepts: (v: Record<string, unknown>) =>
        v.command === "get_state" && v.success === true && !!v.data,
      refusal: (v: Record<string, unknown>) => v.error,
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
    // The program numbers its own requests from 1 as well.
    answers: (v: Record<string, unknown>) => v.id === 1 && v.method === undefined,
    accepts: (v: Record<string, unknown>) =>
      !v.error &&
      (codex
        ? typeof object(v.result).userAgent === "string"
        : object(v.result).protocolVersion === 1),
    refusal: (v: Record<string, unknown>) => object(v.error).message,
    /** Then an empty chat, without a message. The others open theirs before they answer. */
    session: codex
      ? [
          { jsonrpc: "2.0", method: "initialized" },
          {
            id: 2,
            jsonrpc: "2.0",
            method: "thread/start",
            params: { cwd: home, ephemeral: true },
          },
        ]
      : [
          {
            id: 2,
            jsonrpc: "2.0",
            method: "session/new",
            params: { cwd: home, mcpServers: [] },
          },
        ],
  };
}

const HOME_PREFIX = "sshcode-handshake-";
/** On a busy server healthy programs needed up to two minutes, most of it before their first answer. */
const START_MS = 5 * 60_000;
/** For the last words of a program that ends, or that only closed its input. */
const LAST_WORDS_MS = 1000;
/** Well past the time a check may take. */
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

/**
 * Starts the program and opens an empty chat, never with a prompt. Ignores unrelated notifications,
 * noise and provider output. Limits bytes as well as time, including when a probe spawns helpers.
 * Only a program that says nothing takes too long: a "no" or an early end is an answer.
 */
export async function verifyStartup(
  kind: ProbeKind,
  executable: string,
  signal: AbortSignal,
  hermesOwner?: string,
  machine?: "Mac" | "Remote",
) {
  await removeLeftoverHomes(NodeOS.tmpdir());
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), HOME_PREFIX));
  const spec = handshake(kind, home);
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
    signal = AbortSignal.any([signal, AbortSignal.timeout(START_MS)]);
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const proc = NodeChildProcess.spawn(launcher.command, launcher.args, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: home,
        env,
        detached: true,
      });
      let buffer = "",
        complaint = "",
        size = 0,
        opening = false,
        done = false;
      const stop = (problem?: Error) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", abort);
        proc.stderr?.destroy();
        if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
          try {
            signalProcessGroup(proc.pid, "SIGKILL");
          } catch {
            /* exited */
          }
        }
        if (problem) reject(problem);
        else resolve();
      };
      const abort = () => {
        const said = lastWords(complaint);
        stop(
          signal.aborted
            ? new HarnessTimeoutError()
            : new Error(said ? `It stopped while starting: ${said}` : "It stopped while starting."),
        );
      };
      const send = (messages: ReadonlyArray<object>) =>
        proc.stdin.write(messages.map((message) => JSON.stringify(message) + "\n").join(""));
      const soon = (act: () => void) =>
        void NodeTimersPromises.setTimeout(LAST_WORDS_MS, undefined, { ref: false }).then(act);
      signal.addEventListener("abort", abort, { once: true });
      proc.on("error", (error: NodeJS.ErrnoException) =>
        stop(
          outOfProcesses(error.code)
            ? new HarnessTimeoutError()
            : new Error(`It could not start${error.code ? ` (${error.code})` : ""}.`),
        ),
      );
      // Not started, so it may have no streams either. The error follows.
      if (proc.pid === undefined) return;
      proc.on("close", abort);
      // A helper that lives on may hold the error output open.
      proc.on("exit", () => soon(() => proc.stderr.destroy()));
      proc.stdout.on("error", abort);
      proc.stdin.on("error", () => soon(abort));
      proc.stderr.on("error", () => {});
      proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        complaint = (complaint + chunk).slice(-16 * 1024);
      });
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        size += chunk.length;
        // An opened chat lists every model.
        if (size > 4 * 1024 * 1024) return stop(new Error("It printed too much while starting."));
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          let message;
          try {
            message = object(JSON.parse(raw));
          } catch {
            continue; // not a reply
          }
          if (opening) {
            if (message.id !== 2 || message.method !== undefined) continue;
            const problem = sessionProblem(kind, message);
            return stop(problem === null ? undefined : new Error(problem));
          }
          if (!spec.answers(message)) continue;
          if (!spec.accepts(message)) {
            const refusal = spec.refusal(message);
            return stop(
              new Error(
                typeof refusal === "string" && refusal.trim()
                  ? `It refused to start: ${refusal}`
                  : "It speaks another version of the protocol than SSHCode.",
              ),
            );
          }
          if (!("session" in spec)) return stop();
          opening = true;
          send(spec.session);
        }
      });
      send([spec.input]);
    });
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 2 });
  }
}
