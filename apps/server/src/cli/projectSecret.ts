// @effect-diagnostics nodeBuiltinImport:off -- Private CLI process and OS keyring boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import type * as NodeNet from "node:net";
import { AsyncEntry } from "@napi-rs/keyring";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { installedStateDir, vaultServiceName } from "@t3tools/shared/browserPeer";
import { planCommand } from "../secrets/ApiKeyLedger.ts";
import {
  callerProof,
  decodeLease,
  launchAccount,
  launchProof,
  sdkVariables,
  tokenPattern,
} from "../secrets/CommandLease.ts";
import { createSecretRedactor } from "../secrets/SecretRedactor.ts";

type LocalRead = (id: string) => Promise<string | null | undefined>;
export const localRead =
  (platform: NodeJS.Platform): LocalRead =>
  (id) => {
    if (platform !== "darwin" && platform !== "linux") throw new Error();
    const state = installedStateDir(NodeOS.userInfo().homedir);
    return new AsyncEntry(vaultServiceName(state), id).getPassword();
  };

function connect(port: number, token: string, cwd: string, nonce: string, proof: string) {
  return new Promise<{ socket: NodeNet.Socket; line: string }>((resolve, reject) => {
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
      const read = (chunk: Buffer) => {
        if (line.length + chunk.length > 16384) return abort();
        line += chunk.toString("latin1");
        if (!line.endsWith("\n")) return;
        socket.setTimeout(0);
        socket.off("close", fail);
        socket.off("data", read);
        socket.once("data", abort);
        resolve({ socket, line: line.slice(0, -1) });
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

/** Run as the invoking shell user. The server never accepts an executable,
 * arguments, environment or stdin to execute. Its connection is the lifetime
 * of this command's HTTP tokens. Only a verified native lease opens the vault. */
export async function runProjectCommand(input: Input, read: LocalRead) {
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
  const { socket, line } = await connect(port, match[2]!, cwd, nonce, proof);
  try {
    const split = line.indexOf(":");
    const launch = line.slice(0, split),
      body = line.slice(split + 1);
    const lease = decodeLease(body);
    if (split < 0 || (!lease.local.length && !lease.modal)) throw new Error();
    const vars = sdkVariables(lease.local, port);
    const redact = [match[2]!, ...lease.local.map(({ token }) => token)];
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (
        /^(?:(?:all|http|https|ftp|socks)_proxy|NODE_USE_ENV_PROXY|SSHCODE_API_BASE|SSHCODE_MCP_LAUNCH|SSLKEYLOGFILE)$/i.test(
          name,
        )
      )
        delete env[name];
    }
    if (lease.local.some((e) => e.variable === "GEMINI_API_KEY")) {
      delete env.GOOGLE_API_KEY;
      delete env.GOOGLE_GENAI_USE_VERTEXAI;
    }
    if (lease.local.some((e) => e.variable === "ANTHROPIC_API_KEY"))
      delete env.ANTHROPIC_AUTH_TOKEN;
    if (lease.modal) {
      if (!tokenPattern.test(launch)) throw new Error();
      if (
        !NodeCrypto.timingSafeEqual(
          Buffer.from(launch, "hex"),
          Buffer.from(launchProof(signing, nonce, cwd, input.ticket, body), "hex"),
        )
      )
        throw new Error();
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
        env: {
          ...env,
          NO_PROXY: "127.0.0.1,localhost,::1",
          no_proxy: "127.0.0.1,localhost,::1",
          ...vars,
        },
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
      const interrupt = () => signal("SIGINT");
      const cleanup = () => {
        socket.off("close", stopWithoutKey);
        process.off("exit", stop);
        process.off("SIGHUP", stop);
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", stop);
        socket.destroy();
      };
      socket.once("close", stopWithoutKey);
      process.once("exit", stop);
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", stop);
      process.once("SIGHUP", stop);
      if (lease.modal)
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
