// @effect-diagnostics nodeBuiltinImport:off -- Private CLI process and OS keyring boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import type * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncEntry } from "@napi-rs/keyring";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { installedStateDir, vaultServiceName } from "@t3tools/shared/browserPeer";
import { planCommand, safeForOneUse, StoredKey } from "../secrets/ApiKeyLedger.ts";
import {
  callerProof,
  decodeLease,
  launchAccount,
  launchProof,
  LEASE_BYTES,
  leaseStands,
  sdkVariables,
  tokenPattern,
} from "../secrets/CommandLease.ts";
import { createSecretRedactor } from "../secrets/SecretRedactor.ts";

type LocalRead = (id: string) => Promise<string | null | undefined>;
const stateOf = (platform: NodeJS.Platform) => {
  if (platform !== "darwin" && platform !== "linux") throw new Error();
  return installedStateDir(NodeOS.userInfo().homedir);
};
export const localRead =
  (platform: NodeJS.Platform): LocalRead =>
  (id) =>
    new AsyncEntry(vaultServiceName(stateOf(platform)), id).getPassword();

const decodeKey = Schema.decodeUnknownOption(StoredKey);
/** The key list, read as its owner. Rejects while it cannot be read or is half written. */
export type LocalList = () => Promise<readonly StoredKey[]>;
export const localList =
  (platform: NodeJS.Platform): LocalList =>
  () =>
    keyListIn(stateOf(platform))();
/**
 * Asks the server that runs on this state folder now about a chat, over its control socket
 * (`POST /local/key-chat`). No server, an older one and one that cannot tell are `unknown`.
 */
export const chatIn =
  (state: string): NonNullable<Alone["chat"]> =>
  (chatId) =>
    Effect.runPromise(
      ControlClient.request({
        runtimeStatePath: NodePath.join(state, "server-runtime.json"),
        method: "POST",
        route: "/local/key-chat",
        body: JSON.stringify({ chatId }),
      }).pipe(
        Effect.as("private" as const),
        Effect.catch((error) =>
          Effect.succeed(
            error.stage === "request" && error.status === 403
              ? ("ended" as const)
              : ("unknown" as const),
          ),
        ),
        Effect.provide(NodeServices.layer),
      ),
    );
export const localChat =
  (platform: NodeJS.Platform): NonNullable<Alone["chat"]> =>
  (chatId) =>
    chatIn(stateOf(platform))(chatId);
/** The key list of the server whose state folder this is. */
export const keyListIn =
  (state: string): LocalList =>
  async () => {
    const file = await NodeFSP.open(
      NodePath.join(state, "sshcode-api-keys.json"),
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
      const rows: unknown = JSON.parse(await file.readFile("utf8"));
      if (!Array.isArray(rows)) throw new Error();
      // A launcher outlives updates. A key that a newer build wrote with a word this one does
      // not know is left out, as if it were gone: one such key must not hide all the others.
      return rows.flatMap((row) => Option.toArray(decodeKey(row)));
    } finally {
      await file.close();
    }
  };

function connect(port: number, token: string, cwd: string, nonce: string, proof: string) {
  return new Promise<{
    socket: NodeNet.Socket;
    line: string;
    /** The server said that it ends this command: anything it sends after the lease says so. */
    ended: () => boolean;
  }>((resolve, reject) => {
    const fail = () => reject(new Error());
    const request = NodeHttp.request({
      hostname: "127.0.0.1",
      port,
      method: "GET",
      path: "/connect",
      agent: false,
      headers: {
        authorization: "Bearer " + token,
        connection: "Upgrade",
        upgrade: "sshcode-mcp",
        "x-sshcode-cwd": Buffer.from(cwd).toString("base64url"),
        "x-sshcode-nonce": nonce,
        "x-sshcode-proof": proof,
      },
    });
    request.setTimeout(10_000, () => request.destroy(new Error()));
    request.once("error", fail);
    request.once("response", (res) => {
      res.destroy();
      fail();
    });
    request.once("upgrade", (res, socket, head) => {
      const abort = () => {
        socket.destroy();
        fail();
      };
      socket.on("error", abort);
      if (res.statusCode !== 101 || res.headers.upgrade !== "sshcode-mcp") return abort();
      socket.setTimeout(30_000, abort);
      socket.once("close", fail);
      socket.once("end", () => socket.destroy());
      let line = "";
      let ended = false;
      const read = (chunk: Buffer) => {
        if (line.length + chunk.length > LEASE_BYTES) return abort();
        line += chunk.toString("latin1");
        if (!line.endsWith("\n")) return;
        socket.setTimeout(0);
        socket.off("close", fail);
        socket.off("data", read);
        socket.once("data", () => {
          ended = true;
          socket.destroy();
        });
        resolve({ socket, line: line.slice(0, -1), ended: () => ended });
      };
      socket.on("data", read);
      read(head);
    });
    request.end();
  });
}

/** The approved command itself did not start. Its text is safe to print. */
export class ProgramStartError extends Error {
  override readonly name = "ProgramStartError";
  constructor() {
    super(
      "The program could not be started. Check that it exists, then call prepare_api_key again; each ticket works once.",
    );
  }
}

const KEY_CLOSED =
  "SSHCode ended this command: its key was changed or revoked, or SSHCode restarted. Call prepare_api_key again.";

type Input = {
  readonly ticket: string;
  readonly command: readonly string[];
  readonly stdout?: (chunk: Buffer) => void;
  readonly stderr?: (chunk: Buffer) => void;
};

/** Of the looks into the key list, how many also ask the server about the chat. */
const ASK_SERVER_EVERY = 4;

/** How a command that holds its keys goes on once the server is gone. */
type Alone = {
  readonly list: LocalList;
  /**
   * What the server that runs now says about the command's chat: `ended` once it is shared,
   * linked or deleted, which no key list shows. Anything else, and no server, is no answer.
   */
  readonly chat?: (chatId: string) => Promise<"private" | "ended" | "unknown">;
  /** Between two looks into the key list. */
  readonly everyMs?: number;
  /** A list that stays unreadable this long counts as a no. */
  readonly unreadableMs?: number;
  readonly now?: () => number;
};

/**
 * Run as the invoking shell user. The server never accepts an executable,
 * arguments, environment or stdin to execute. Its connection is the lifetime
 * of this command's HTTP tokens. Only a verified native lease opens the vault.
 *
 * A command that holds every key itself goes on when the server stops: the server says when it
 * ends one on purpose, and after a close without that word the launcher looks in the key list
 * by itself, at once and then every few seconds, and ends the command when its keys no longer
 * stand there. It also asks the server that runs by then whether its chat is still private.
 */
export async function runProjectCommand(input: Input, read: LocalRead, alone?: Alone) {
  const match = /^([1-9][0-9]{0,4}):([0-9a-f]{64})$/.exec(input.ticket);
  if (
    !match ||
    Number(match[1]) > 65535 ||
    !input.command[0] ||
    planCommand(input.command) ||
    input.command.some((s) => s.includes("\0"))
  )
    throw new Error();
  const cwd = process.cwd(),
    nonce = NodeCrypto.randomBytes(32).toString("hex");
  const port = Number(match[1]);
  // Only the vault's OS user can prove itself to the gate; the ticket alone,
  // visible to other accounts in argv, never yields a command token.
  const signing = await read(launchAccount);
  if (!signing || !tokenPattern.test(signing)) throw new Error();
  const proof = callerProof(signing, nonce, cwd, input.ticket);
  const { socket, line, ended } = await connect(port, match[2]!, cwd, nonce, proof);
  try {
    const split = line.indexOf(":");
    const launch = line.slice(0, split),
      body = line.slice(split + 1);
    const lease = decodeLease(body);
    const native = lease.native ?? [];
    if (split < 0 || (!lease.local.length && !lease.modal && !native.length)) throw new Error();
    const vars = sdkVariables(lease.local, port);
    const redact = [match[2]!, ...lease.local.map(({ token }) => token)];
    const env = { ...process.env };
    // A local address must not go through a proxy. Without one, the caller's network settings stay.
    const relayed = lease.local.length > 0 || lease.modal !== undefined;
    for (const name of Object.keys(env)) {
      if (
        /^(?:SSHCODE_API_BASE|SSHCODE_MCP_LAUNCH|SSLKEYLOGFILE)$/i.test(name) ||
        (relayed && /^(?:(?:all|http|https|ftp|socks)_proxy|NODE_USE_ENV_PROXY)$/i.test(name))
      )
        delete env[name];
    }
    if (relayed) env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost,::1";
    if (lease.local.some((e) => e.variable === "GEMINI_API_KEY")) {
      delete env.GOOGLE_API_KEY;
      delete env.GOOGLE_GENAI_USE_VERTEXAI;
    }
    if (lease.local.some((e) => e.variable === "ANTHROPIC_API_KEY"))
      delete env.ANTHROPIC_AUTH_TOKEN;
    if (lease.modal || native.length) {
      if (!tokenPattern.test(launch)) throw new Error();
      if (
        !NodeCrypto.timingSafeEqual(
          Buffer.from(launch, "hex"),
          Buffer.from(launchProof(signing, nonce, cwd, input.ticket, body), "hex"),
        )
      )
        throw new Error();
    }
    for (const { id, variables } of native) {
      const value = await read(id);
      if (!value) throw new Error();
      for (const name of variables) {
        if (!safeForOneUse(name) || (vars[name] !== undefined && vars[name] !== value))
          throw new Error();
        vars[name] = value;
      }
      redact.push(value);
    }
    if (lease.modal) {
      const [id, secret] = await Promise.all([read(lease.modal.id), read(lease.modal.secret)]);
      if (!id || !secret || socket.destroyed) throw new Error();
      for (const name of Object.keys(env))
        if (
          /^MODAL_(?:SERVER_URL|CONFIG_PATH|ACCESS_TOKEN|TOKEN_ID|TOKEN_SECRET|OIDC_.+|OAUTH_.+)$/.test(
            name,
          )
        )
          delete env[name];
      vars.MODAL_TOKEN_ID = id;
      vars.MODAL_TOKEN_SECRET = secret;
      redact.push(id, secret);
    }
    if (socket.destroyed || process.cwd() !== cwd) throw new Error();
    return await new Promise<number>((resolve, reject) => {
      const child = NodeChildProcess.spawn(input.command[0]!, input.command.slice(1), {
        cwd,
        shell: false,
        env: { ...env, ...vars },
        stdio: ["inherit", "pipe", "pipe"],
        detached: true,
      });
      const stdout = createSecretRedactor(
        redact,
        input.stdout ??
          ((buf) => {
            process.stdout.write(buf);
          }),
      );
      const stderr = createSecretRedactor(
        redact,
        input.stderr ??
          ((buf) => {
            process.stderr.write(buf);
          }),
      );
      child.stdout.on("data", stdout.push);
      child.stderr.on("data", stderr.push);
      const signal = (sig: NodeJS.Signals) => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        try {
          signalProcessGroup(child.pid, sig);
        } catch {
          child.kill(sig);
        }
      };
      const stop = () => signal("SIGKILL");
      let keyClosed = false;
      const stopWithoutKey = () => {
        keyClosed = true;
        stop();
      };
      // The proof above covers the lease, so this is what the server granted.
      const watch = lease.local.length ? undefined : lease.watch;
      const now = alone?.now ?? Date.now;
      let look: ReturnType<typeof NodeTimers.setTimeout> | undefined;
      let finished = false;
      let unreadableSince: number | undefined;
      let looks = 0;
      const onClose = () => {
        if (!watch || !alone || ended()) return stopWithoutKey();
        const check = async () => {
          const rows = await alone.list().catch(() => undefined);
          if (finished) return;
          const at = now();
          // A list that is being written is no answer yet.
          if (rows) unreadableSince = undefined;
          else unreadableSince ??= at;
          if (
            rows
              ? !leaseStands(rows, watch, at)
              : at - unreadableSince! >= (alone.unreadableMs ?? 120_000)
          )
            return stopWithoutKey();
          // The server is asked less often than the list is read: each answer costs it a file.
          if (alone.chat && looks++ % ASK_SERVER_EVERY === 0) {
            const chat = await alone.chat(watch.access.chat.id).catch(() => "unknown" as const);
            if (finished) return;
            if (chat === "ended") return stopWithoutKey();
          }
          // @effect-diagnostics-next-line globalTimers:off -- Cleared when the program ends.
          look = NodeTimers.setTimeout(() => void check(), alone.everyMs ?? 3_000);
        };
        void check();
      };
      const interrupt = () => signal("SIGINT");
      const cleanup = () => {
        finished = true;
        if (look) NodeTimers.clearTimeout(look);
        socket.off("close", onClose);
        process.off("exit", stop);
        process.off("SIGHUP", stop);
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", stop);
        socket.destroy();
      };
      if (socket.destroyed) onClose();
      else socket.once("close", onClose);
      process.once("exit", stop);
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", stop);
      process.once("SIGHUP", stop);
      if (lease.modal || native.length)
        child.once("spawn", () => {
          if (!socket.destroyed) socket.write(Buffer.from([1]));
        });
      child.once("exit", cleanup);
      child.once("error", () => {
        cleanup();
        reject(new ProgramStartError());
      });
      child.once("close", (code, sig) => {
        stdout.end();
        if (keyClosed) stderr.push(Buffer.from(`\n${KEY_CLOSED}\n`));
        stderr.end();
        resolve(code ?? (sig === "SIGINT" ? 130 : 143));
      });
    });
  } finally {
    socket.destroy();
  }
}
