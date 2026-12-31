// @effect-diagnostics nodeBuiltinImport:off -- CLI process/stream boundary. Child output must pass through the redactor.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import { planCommand, safeForOneUse } from "../secrets/ApiKeyLedger.ts";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { Argument, Command, Flag } from "effect/cli";

import { createSecretRedactor } from "../secrets/SecretRedactor.ts";
export { createSecretRedactor };

const decodeKeyResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.String, base: Schema.String, token: Schema.String }),
  ),
);

export const TICKET_USED =
  "This ticket was already used; each works once. Call prepare_api_key again and run the new command it returns.";
// The gate drops a spent, expired or revoked project ticket the same way, so
// the CLI can only name the retry step.
export const PROJECT_TICKET_REFUSED =
  "This ticket was already used or has expired. Call prepare_api_key again and run the new command it returns right away, on the same computer.";
// Only a server that gives one request at a time hands out these tickets, and it connects no
// program or address either, so the way out is a copy the user allows.
export const NO_KNOWN_PROVIDER =
  "SSHCode knows no address for this key, so this command cannot use it. Call request_secret for it; the user can pick the saved key on that card.";
const PLAN_SIGN_IN = "Use the existing provider plan sign-in.";

class SecretRunError extends Error {
  override readonly name = "SecretRunError";
  constructor(message?: string) {
    super(
      message ??
        "Could not run with this API key. Call prepare_api_key again and use its command on the server host.",
    );
  }
}

const MAX_TICKET_RESPONSE_BYTES = 8 * 1024;

function exchangeLoopbackTicket(
  endpoint: URL,
  ticket: string,
): Promise<{ readonly status: number; readonly body: string }> {
  const hostname = endpoint.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = endpoint.port ? Number(endpoint.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new SecretRunError());
  }
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        hostname,
        port,
        path: endpoint.pathname,
        method: "POST",
        agent: false,
        headers: { authorization: `Bearer ${ticket}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_TICKET_RESPONSE_BYTES) {
            res.destroy();
            reject(new SecretRunError());
            return;
          }
          chunks.push(chunk);
        });
        res.once("error", () => reject(new SecretRunError()));
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.setTimeout(10_000, () => req.destroy(new SecretRunError()));
    req.once("error", () => reject(new SecretRunError()));
    req.end();
  });
}

/** A single local grant, never an API credential, reaches the child. */
export async function runSecretCommand(input: {
  readonly endpoint: string;
  readonly ticket: string;
  readonly name: string;
  readonly command: ReadonlyArray<string>;
  readonly stdout?: (bytes: Buffer) => void;
  readonly stderr?: (bytes: Buffer) => void;
}): Promise<number> {
  try {
    const endpoint = new URL(input.endpoint);
    if (
      endpoint.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      endpoint.pathname !== "/mcp/api-key" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      !input.ticket ||
      input.ticket.length > 120 ||
      /[\s\0]/.test(input.ticket) ||
      !/^[A-Z_][A-Z0-9_]{0,127}$/.test(input.name) ||
      !input.command[0] ||
      input.command.some((arg) => arg.includes("\0")) ||
      !safeForOneUse(input.name)
    )
      throw new SecretRunError();
    if (planCommand(input.command)) throw new SecretRunError(PLAN_SIGN_IN);
    // Direct loopback socket only: ignores HTTP_PROXY / NODE_USE_ENV_PROXY and never follows redirects.
    const response = await exchangeLoopbackTicket(endpoint, input.ticket);
    if (response.status === 410) throw new SecretRunError(TICKET_USED);
    if (response.status === 409) throw new SecretRunError(NO_KNOWN_PROVIDER);
    if (response.status !== 200) throw new SecretRunError();
    const payload = decodeKeyResponse(response.body);
    const base = new URL(payload.base);
    if (
      payload.name !== input.name ||
      base.protocol !== "http:" ||
      base.hostname !== "127.0.0.1" ||
      !base.port ||
      base.origin !== payload.base ||
      !/^[a-f0-9]{64}$/.test(payload.token)
    )
      throw new SecretRunError();
    const value = payload.token;
    return await new Promise<number>((resolve, reject) => {
      const child = NodeChildProcess.spawn(input.command[0]!, input.command.slice(1), {
        shell: false,
        env: { ...process.env, [input.name]: value, SSHCODE_API_BASE: payload.base },
        stdio: ["inherit", "pipe", "pipe"],
      });
      const stdout = createSecretRedactor(
        [value],
        input.stdout ??
          ((bytes) => {
            process.stdout.write(bytes);
          }),
      );
      const stderr = createSecretRedactor(
        [value],
        input.stderr ??
          ((bytes) => {
            process.stderr.write(bytes);
          }),
      );
      child.stdout.on("data", stdout.push);
      child.stderr.on("data", stderr.push);
      const interrupt = () => child.kill("SIGINT");
      const terminate = () => child.kill("SIGTERM");
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      const cleanup = () => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      };
      child.on("error", () => {
        cleanup();
        reject(new SecretRunError());
      });
      child.on("close", (code, signal) => {
        cleanup();
        stdout.end();
        stderr.end();
        resolve(code ?? (signal === "SIGINT" ? 130 : 143));
      });
    });
  } catch (error) {
    throw error instanceof SecretRunError ? error : new SecretRunError();
  }
}

const run = Command.make("run", {
  endpoint: Flag.String("endpoint"),
  ticket: Flag.String("ticket"),
  name: Flag.String("env"),
  command: Argument.String("command").pipe(Argument.variadic({ min: 1 })),
}).pipe(
  Command.withDescription(
    "Run one provider request via SSHCODE_API_BASE with the local token in the named variable. First call prepare_api_key.",
  ),
  Command.withHandler((input) =>
    Effect.tryPromise({
      try: () => runSecretCommand(input),
      catch: (error) => (error instanceof SecretRunError ? error : new SecretRunError()),
    }).pipe(
      Effect.tap((code) =>
        Effect.sync(() => {
          process.exitCode = code;
        }),
      ),
      Effect.asVoid,
    ),
  ),
);
const project = Command.make("project", {
  ticket: Flag.String("ticket"),
  command: Argument.String("command").pipe(Argument.variadic({ min: 1 })),
}).pipe(
  Command.withDescription("Run a command with the project keys approved by the owner."),
  Command.withHandler((input) =>
    Effect.flatMap(HostProcess.Platform, (platform) =>
      // A refusal prints one line to stderr and exits 1. It never echoes the
      // ticket or command and never prints a stack trace.
      Effect.promise(async () => {
        try {
          const { runProjectCommand, localRead, localList, localChat } =
            await import("./projectSecret.ts");
          return await runProjectCommand(input, localRead(platform), {
            list: localList(platform),
            chat: localChat(platform),
          });
        } catch (error) {
          process.stderr.write(
            `${
              error instanceof Error && error.name === "ProgramStartError"
                ? error.message
                : planCommand(input.command)
                  ? PLAN_SIGN_IN
                  : PROJECT_TICKET_REFUSED
            }\n`,
          );
          return 1;
        }
      }).pipe(
        Effect.tap((code) =>
          Effect.sync(() => {
            process.exitCode = code;
          }),
        ),
        Effect.asVoid,
      ),
    ),
  ),
);
const exec = Command.make("exec", {
  kind: Flag.String("kind"),
  tool: Flag.String("tool"),
  command: Argument.String("command").pipe(Argument.variadic({ min: 1 })),
}).pipe(
  Command.withDescription("Launch a connected tool with its current private credentials."),
  Command.withHandler((input) =>
    Effect.flatMap(HostProcess.Platform, (platform) =>
      Effect.tryPromise({
        try: async () => (await import("./connectedTool.ts")).runConnectedTool(input, platform),
        catch: (error) =>
          new SecretRunError(
            error instanceof Error && error.name === "ToolRefusal"
              ? error.message
              : "Could not start this tool. Call prepare_api_key with connect, the exact executable and its public arguments; the owner is asked.",
          ),
      }),
    ).pipe(
      Effect.tap((code) =>
        Effect.sync(() => {
          process.exitCode = code;
        }),
      ),
      Effect.asVoid,
    ),
  ),
);
const mcp = Command.make("mcp").pipe(
  Command.withDescription("Attach an MCP server to this SSHCode session."),
  Command.withHandler(() =>
    Effect.tryPromise({
      try: async () => (await import("./connectedTool.ts")).attachMcp(),
      catch: () => new SecretRunError("This MCP launch has expired. Reconnect the server."),
    }),
  ),
);
export const secretCommand = Command.make("secret").pipe(
  Command.withDescription("Use saved API keys without displaying their values."),
  Command.withSubcommands([run, project, exec, mcp]),
);
