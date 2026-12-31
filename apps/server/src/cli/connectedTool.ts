// @effect-diagnostics nodeBuiltinImport:off -- OS credential store and an inherited local process pipe. No HTTP endpoint.
import { AsyncEntry } from "@napi-rs/keyring";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeTimers from "node:timers";
import { jobUsageFilename } from "../secrets/ProjectKeyUsage.ts";
import { destinationDifference } from "../secrets/ToolDestination.ts";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { StoredKey, active, validateConnection } from "../secrets/ApiKeyLedger.ts";
import { vaultServiceName } from "../secrets/ApiKeyVault.ts";
import { launchBoundCommand } from "../secrets/BoundCommand.ts";
import { installedStateDir } from "@t3tools/shared/browserPeer";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(StoredKey)));
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export type ToolRequest = {
  readonly kind: string;
  readonly tool: string;
  readonly command: ReadonlyArray<string>;
};

/** Why a connected tool may not start. Names only what the owner saw or the caller typed. */
export class ToolRefusal extends Error {
  override readonly name = "ToolRefusal";
}

export function selectToolBindings(
  rows: readonly StoredKey[],
  input: Pick<ToolRequest, "kind" | "tool">,
  command: readonly string[],
  device: "Mac" | "Remote",
  now: number,
  /** Where the typed program leads. */
  real = command[0],
) {
  const matches = rows.flatMap((item) =>
    active(item) && item.scope === "all" && (item.expiresAt === null || item.expiresAt > now)
      ? (item.connections ?? []).flatMap((binding) =>
          // A key kept on one computer (no revision) can only be connected there, whatever
          // name that computer goes by. A key two computers share runs where its connection says.
          (binding.device === device || !item.revision) &&
          binding.kind === input.kind &&
          binding.tool === input.tool &&
          validateConnection(binding, item)
            ? [{ id: item.id, name: item.name, binding }]
            : [],
        )
      : [],
  );
  const seenVars = new Set<string>();
  let stdinCount = 0;
  for (const { binding } of matches) {
    if (seenVars.has(binding.variable)) throw new Error();
    seenVars.add(binding.variable);
    if (binding.delivery === "stdin") stdinCount += 1;
  }
  if (stdinCount > 1) throw new Error();
  const again = "Call prepare_api_key with connect and exactly this command.";
  if (!matches.length)
    throw new ToolRefusal(`No ${input.kind} named ${input.tool} is connected here. ${again}`);
  for (const { binding, name } of matches) {
    const differs = destinationDifference(binding, command, [], name, real);
    if (differs === "program")
      throw new ToolRefusal(
        binding.target === command[0]
          ? `The program differs: ${binding.target} leads to ${real} now, not to what the owner approved. ${again}`
          : `The program differs: ${input.tool} is approved as ${binding.target}. ${again}`,
      );
    if (differs === "arguments")
      throw new ToolRefusal(
        `The arguments differ from those the owner approved for ${input.tool}. ${again}`,
      );
    if (differs) throw new Error();
  }
  return matches;
}

const activeStreamGroups = new Set<number>();
const killActiveStreamGroups = () => {
  for (const pgid of activeStreamGroups) {
    try {
      signalProcessGroup(pgid, "SIGKILL");
    } catch {
      // Group already exited.
    }
  }
  activeStreamGroups.clear();
};

function trackStreamGroup(pgid: number) {
  if (activeStreamGroups.size === 0) process.on("exit", killActiveStreamGroups);
  activeStreamGroups.add(pgid);
  return () => {
    activeStreamGroups.delete(pgid);
    if (activeStreamGroups.size === 0) process.off("exit", killActiveStreamGroups);
  };
}

/** Runs in the owner's Unix account. Re-open the current index on every
 * launch, even with the server asleep. There is no CLI that prints a key. */
export async function runConnectedTool(input: ToolRequest, platform: string) {
  if (!input.command.length || (platform !== "darwin" && platform !== "linux")) throw new Error();
  // MCP and model launches require a session grant, never this offline path.
  if (
    !["command", "job", "service"].includes(input.kind) ||
    !NodePath.isAbsolute(input.command[0]!)
  )
    throw new Error();
  const { command } = input;
  const real = await NodeFSP.realpath(command[0]!).catch(() => {
    throw new ToolRefusal(`There is no program at ${command[0]}.`);
  });
  const mac = platform === "darwin";
  const root = installedStateDir(NodeOS.userInfo().homedir);
  const service = vaultServiceName(root);
  const read = async () => {
    const file = await NodeFSP.open(
      NodePath.join(root, "sshcode-api-keys.json"),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const st = await file.stat();
      if (
        !st.isFile() ||
        st.uid !== process.getuid?.() ||
        st.mode & 0o077 ||
        st.nlink !== 1 ||
        st.size > 4 * 1024 * 1024
      )
        throw new Error();
      return decode(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  };
  const collect = async () =>
    selectToolBindings(
      await read(),
      input,
      command,
      mac ? "Mac" : "Remote",
      Effect.runSync(Clock.currentTimeMillis),
      real,
    );
  const selected = await collect();
  const values = await Promise.all(
    selected.map(async ({ id, name, binding }) => {
      const key = await new AsyncEntry(service, id).getPassword();
      if (!key) throw new Error();
      const report =
        binding.kind === "job" && selected.length === 1 ? jobUsageFilename(id, binding) : undefined;
      return { ...binding, name, value: key, ...(report ? { usageFile: report } : {}) };
    }),
  );
  if (encode(selected) !== encode(await collect())) throw new Error();
  return launchTool(command, Redacted.make(encode(values)));
}

/** Exit status and filtered output are the only result channels. */
export async function launchTool(
  command: readonly string[],
  bindings: Redacted.Redacted<string>,
  stream?: import("node:stream").Duplex,
  killGraceMs = 5_000,
  shutdownSignal?: AbortSignal,
) {
  return new Promise<number>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      "/usr/bin/python3",
      ["-I", "-c", launchBoundCommand, ...command],
      {
        shell: false,
        // Give attached MCP launches their own process group so revocation and
        // server shutdown terminate the launcher, tool child, and descendants
        // together; standalone jobs stay in the caller's process group.
        detached: Boolean(stream),
        stdio: stream
          ? ["pipe", "pipe", "ignore", "pipe"]
          : ["inherit", "inherit", "inherit", "pipe"],
        env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
      },
    );
    // A spawn that failed can report pid 0 on macOS, and kill(-0) would signal
    // this server's own process group. Only a real child's group is ours.
    const group = stream && child.pid !== undefined && child.pid > 1 ? child.pid : undefined;
    const untrack = group === undefined ? undefined : trackStreamGroup(group);
    const privatePipe = child.stdio[3];
    let forceKill: ReturnType<typeof NodeTimers.setTimeout> | undefined;
    const signalTree = (sig: NodeJS.Signals) => {
      if (group !== undefined) {
        try {
          signalProcessGroup(group, sig);
          return;
        } catch {
          // Process group may already be gone; fall back to direct child signal.
        }
      }
      // Before a failed spawn reports its error, the handle's pid is 0 and
      // child.kill would signal this server's own group too.
      if (child.pid !== undefined && child.pid > 1) child.kill(sig);
    };
    const interrupt = () => signalTree("SIGINT");
    const terminate = () => {
      if (stream && child.stdin) {
        stream.unpipe(child.stdin);
        child.stdin.end();
      }
      signalTree("SIGTERM");
      if (stream && forceKill === undefined) {
        // @effect-diagnostics-next-line globalTimers:off -- Unrefed fallback for wedged MCP process groups after stream revocation.
        forceKill = NodeTimers.setTimeout(() => signalTree("SIGKILL"), killGraceMs);
        forceKill.unref();
      }
    };
    const forceShutdown = () => {
      if (stream && child.stdin) {
        stream.unpipe(child.stdin);
        child.stdin.end();
      }
      signalTree("SIGKILL");
    };
    // Before any early return, so a refused launch still untracks its group.
    const cleanup = () => {
      if (forceKill !== undefined) {
        NodeTimers.clearTimeout(forceKill);
        forceKill = undefined;
      }
      if (stream?.destroyed || shutdownSignal?.aborted) signalTree("SIGKILL");
      untrack?.();
      shutdownSignal?.removeEventListener("abort", forceShutdown);
      stream?.off("close", terminate);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    };
    child.once("error", () => {
      cleanup();
      reject(new Error());
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolve(code ?? (signal === "SIGINT" ? 130 : 143));
    });
    if (shutdownSignal) {
      if (shutdownSignal.aborted) forceShutdown();
      else shutdownSignal.addEventListener("abort", forceShutdown, { once: true });
    }
    if (stream) {
      stream.once("close", terminate);
      if (!child.stdin || !child.stdout || stream.destroyed) {
        terminate();
        reject(new Error());
        return;
      }
      child.stdin.on("error", () => stream.destroy());
      child.stdout.on("error", () => stream.destroy());
      stream.pipe(child.stdin);
      child.stdout.pipe(stream);
    } else {
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
    }
    if (!privatePipe || !("end" in privatePipe)) {
      signalTree("SIGKILL");
      reject(new Error());
      return;
    }
    privatePipe.once("error", () => {
      signalTree("SIGKILL");
      reject(new Error());
    });
    privatePipe.end(Redacted.value(bindings));
  });
}

// The provider only sees an opaque, single-use handle. It cannot choose a
// different process or URL. The server owns both ends of credential delivery.
export async function attachMcp() {
  const parts = process.env.SSHCODE_MCP_LAUNCH?.match(/^[0-9a-f]{64}:([0-9]{1,5}):([a-f0-9]{64})$/);
  delete process.env.SSHCODE_MCP_LAUNCH;
  if (!parts) throw new Error();
  const port = Number(parts[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  return new Promise<void>((resolve, reject) => {
    const req = NodeHttp.request({
      hostname: "127.0.0.1",
      port,
      path: "/connect",
      method: "GET",
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "sshcode-mcp",
        Authorization: "Bearer " + parts[2],
      },
    });
    req.setTimeout(15_000, () => req.destroy(new Error()));
    req.once("error", () => reject(new Error()));
    req.once("response", (r) => {
      r.resume();
      reject(new Error());
    });
    req.once("upgrade", (_response, socket, head) => {
      socket.setTimeout(0);
      socket.on("error", () => reject(new Error()));
      socket.once("close", () => {
        process.stdin.unpipe(socket);
        process.stdin.pause();
        resolve();
      });
      if (head.length) socket.unshift(head);
      socket.pipe(process.stdout, { end: false });
      process.stdin.pipe(socket);
    });
    req.end();
  });
}
