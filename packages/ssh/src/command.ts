import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { buildSshChildEnvironment, type SshAuthOptions } from "./auth.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";

const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 60_000;
const MAX_SSH_ERROR_OUTPUT_LENGTH = 4_000;

/**
 * ssh is a real executable everywhere (`ssh.exe` on Windows), so it is always
 * spawned directly — cmd.exe shell mode would re-tokenize arguments such as
 * identity-file paths containing spaces.
 */
const sshCommandForPlatform = (platform: NodeJS.Platform): string =>
  platform === "win32" ? "ssh.exe" : "ssh";

export const resolveSshCommand = Effect.map(HostProcess.Platform, sshCommandForPlatform);

const encoder = new TextEncoder();

export interface SshCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunSshCommandOptions extends SshAuthOptions {
  readonly preHostArgs?: ReadonlyArray<string>;
  readonly remoteCommandArgs?: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  /**
   * What the command prints last when it succeeds. A program that a startup file there left running
   * keeps the command open, so `ssh` may never end after it.
   */
  readonly answer?: RegExp;
}

/** How long `ssh` has to end by itself after the answer, which takes it a round trip. */
const SSH_EXIT_AFTER_ANSWER = Duration.seconds(2);

export function parseSshResolveOutput(alias: string, stdout: string): DesktopSshEnvironmentTarget {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const [key, ...rest] = trimmed.split(/\s+/u);
    if (!key || rest.length === 0 || values.has(key)) {
      continue;
    }
    values.set(key, rest.join(" ").trim());
  }

  const hostname = values.get("hostname")?.trim() || alias;
  const username = values.get("user")?.trim() || null;
  const rawPort = values.get("port")?.trim() ?? "";
  const parsedPort = Number.parseInt(rawPort, 10);
  const hostKeyAlias = values.get("hostkeyalias")?.trim();

  return {
    alias,
    hostname,
    username,
    port: Number.isInteger(parsedPort) ? parsedPort : null,
    ...(hostKeyAlias ? { hostKeyAlias } : {}),
  };
}

/** Every name under which ssh may ask for this target's password. */
export const sshPromptHosts = (target: DesktopSshEnvironmentTarget): ReadonlyArray<string> => [
  target.alias,
  target.hostname,
  ...(target.hostKeyAlias === undefined ? [] : [target.hostKeyAlias]),
];

export function targetConnectionKey(target: DesktopSshEnvironmentTarget): string {
  return `${target.alias}\u0000${target.hostname}\u0000${target.username ?? ""}\u0000${target.port ?? ""}`;
}

/** Names the remote state directory for a target: the first 16 hex chars of its SHA-256 key. */
export const remoteStateKey = Effect.fn("ssh/command.remoteStateKey")(function* (
  target: DesktopSshEnvironmentTarget,
): Effect.fn.Return<string, never, Crypto.Crypto> {
  const crypto = yield* Crypto.Crypto;
  const digest = yield* crypto
    .digest("SHA-256", encoder.encode(targetConnectionKey(target)))
    .pipe(Effect.orDie);
  return Hex.encode(digest).slice(0, 16);
});

function buildSshHostSpec(target: DesktopSshEnvironmentTarget): string {
  const destination = target.alias.trim() || target.hostname.trim();
  if (destination.length === 0) {
    throw new Error("SSH target is missing its alias/hostname.");
  }
  return target.username ? `${target.username}@${destination}` : destination;
}

export const buildSshHostSpecEffect = (
  target: DesktopSshEnvironmentTarget,
): Effect.Effect<string, SshInvalidTargetError> =>
  Effect.try({
    try: () => buildSshHostSpec(target),
    catch: (cause) =>
      new SshInvalidTargetError({
        message:
          cause instanceof Error
            ? cause.message
            : "This is not an SSH address. Use one like user@host.",
      }),
  });

export function baseSshArgs(
  target: DesktopSshEnvironmentTarget,
  input?: { readonly batchMode?: "yes" | "no" },
): string[] {
  const batchMode = input?.batchMode ?? "no";
  return [
    "-o",
    `BatchMode=${batchMode}`,
    // The askpass helper has one answer. Asked again, ssh would send the same wrong password
    // three times, which counts as three failed sign-ins and can lock the account.
    ...(batchMode === "no" ? ["-o", "NumberOfPasswordPrompts=1"] : []),
    "-o",
    "ConnectTimeout=10",
    ...(target.port !== null ? ["-p", String(target.port)] : []),
  ];
}

export function getLastNonEmptyOutputLine(stdout: string): string | null {
  return (
    stdout
      .trim()
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .findLast((entry) => entry.length > 0) ?? null
  );
}

export const collectProcessOutput = <E>(
  stream: Stream.Stream<Uint8Array, E>,
): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

export function redactSshErrorOutput(output: string): string {
  const redacted = sanitizeDiagnosticText(output)
    .replace(
      /("(?:access_token|bearerToken|credential|hubToken|pairingToken|token)"\s*:\s*")[^"]+(")/giu,
      "$1[redacted]$2",
    )
    // What a server prints as it starts: its pairing code by itself, in a link and as a QR picture.
    .replace(/^(\s*Token:\s*)\S+/gimu, "$1[redacted]")
    .replace(/([#?&]token=)[^\s&#"']+/giu, "$1[redacted]")
    .replace(/^[ \u2580\u2584\u2588]*[\u2580\u2584\u2588][ \u2580\u2584\u2588]*\r?\n?/gmu, "");
  return redacted.length > MAX_SSH_ERROR_OUTPUT_LENGTH
    ? `${redacted.slice(0, MAX_SSH_ERROR_OUTPUT_LENGTH)}\n[truncated]`
    : redacted;
}

function normalizeSshErrorMessage(input: {
  readonly stdout?: string;
  readonly stderr: string;
  readonly fallbackMessage: string;
}): string {
  const cleanedStderr = input.stderr.trim();
  if (cleanedStderr.length > 0) {
    return cleanedStderr;
  }

  const cleanedStdout = input.stdout?.trim() ?? "";
  return cleanedStdout.length > 0 ? cleanedStdout : input.fallbackMessage;
}

/** ssh asks about an unknown key only in a terminal; here it just ends, with exit code 255. */
function hostKeyFailureMessage(hostSpec: string, exitCode: number, stderr: string) {
  if (exitCode !== 255 || !/^Host key verification failed\.?\s*$/im.test(stderr)) return undefined;
  return /REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)
    ? `${hostSpec} answered with another key than before. If it was not set up anew, something else may be answering in its place. Check it with ssh in a terminal, then try again.`
    : `This computer doesn't know ${hostSpec} yet. Connect to it once with ssh in a terminal and confirm its key, then try again.`;
}

function sshTargetLogFields(target: DesktopSshEnvironmentTarget) {
  return {
    alias: target.alias,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
  };
}

function stdinStream(input: string | undefined) {
  return input === undefined ? Stream.empty : Stream.make(encoder.encode(input));
}

/** The same process, which counts as ended well when it goes on for longer after its answer. */
const endingAfter = Effect.fnUntraced(function* (
  child: Pick<ChildProcessSpawner.ChildProcessHandle, "stdout" | "stderr" | "exitCode">,
  answer: RegExp,
) {
  const answered = yield* Deferred.make<void>();
  const over = Deferred.await(answered).pipe(Effect.andThen(Effect.sleep(SSH_EXIT_AFTER_ANSWER)));
  let text = "";
  return {
    stdout: child.stdout.pipe(
      Stream.decodeText,
      Stream.tap((chunk) => {
        text += chunk;
        return answer.test(text) ? Deferred.succeed(answered, undefined) : Effect.void;
      }),
      Stream.encodeText,
      Stream.interruptWhen(over),
    ),
    stderr: child.stderr.pipe(Stream.interruptWhen(over)),
    exitCode: Effect.raceFirst(
      child.exitCode,
      over.pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
    ),
  };
});

const runSshCommandInScope = Effect.fn("ssh/command.runSshCommand.inScope")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions,
  commandScope: Scope.Scope,
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const hostSpec = yield* buildSshHostSpecEffect(target);
  const environment = yield* buildSshChildEnvironment({
    ...(input.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    ...(input.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    expectedHosts: sshPromptHosts(target),
  }).pipe(
    Effect.provideService(Scope.Scope, commandScope),
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message:
            "The SSH connection could not be prepared. Check that the disk is not full, then try again.",
          cause,
        }),
    ),
  );
  const isResolveOnly = (input.preHostArgs ?? []).includes("-G");
  const args = [
    ...baseSshArgs(target, {
      batchMode: input.batchMode ?? (input.interactiveAuth ? "no" : "yes"),
    }),
    // Abort stalled remote commands within 15s of a silent network drop
    // instead of hanging until the 60s–900s overall command timeout.
    ...(isResolveOnly ? [] : ["-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3"]),
    ...(input.preHostArgs ?? []),
    // An alias starting with `-` would otherwise be parsed as an ssh option.
    "--",
    hostSpec,
    ...(input.remoteCommandArgs ?? []),
  ];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sshCommand = yield* resolveSshCommand;
  yield* Effect.logDebug("ssh.command.start", {
    ...sshTargetLogFields(target),
    command: [sshCommand, ...args],
    hasStdin: input.stdin !== undefined,
    timeoutMs: input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: environment,
        extendEnv: true,
        stdin: {
          stream: stdinStream(input.stdin),
          endOnDone: true,
        },
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, commandScope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: [sshCommand, ...args],
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `SSH could not be started for ${hostSpec}. Check that it is installed.`,
            cause,
          }),
      ),
    );

  const {
    stdout: output,
    stderr: errors,
    exitCode: ended,
  } = input.answer === undefined ? child : yield* endingAfter(child, input.answer);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collectProcessOutput(output), collectProcessOutput(errors), ended.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh", ...args],
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error
              ? cause.message
              : `The SSH command for ${hostSpec} did not finish. Try again.`,
          cause,
        }),
    ),
  );

  if (exitCode !== 0) {
    const diagnosticStdout = redactSshErrorOutput(stdout);
    // The far computer may quote its own log and the commands in it.
    const diagnosticStderr = redactSshErrorOutput(stderr);
    yield* Effect.logWarning("ssh.command.failed", {
      ...sshTargetLogFields(target),
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr: diagnosticStderr,
    });
    return yield* new SshCommandError({
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr: diagnosticStderr,
      message:
        hostKeyFailureMessage(hostSpec, exitCode, stderr) ??
        normalizeSshErrorMessage({
          stdout: diagnosticStdout,
          stderr: diagnosticStderr,
          fallbackMessage: `${hostSpec} refused the SSH command (error ${exitCode}). Check that you can sign in there with ssh in a terminal.`,
        }),
    });
  }

  yield* Effect.logDebug("ssh.command.succeeded", {
    ...sshTargetLogFields(target),
    command: ["ssh", ...args],
  });
  return { stdout, stderr };
});

export const runSshCommand = Effect.fn("ssh/command.runSshCommand")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions = {},
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  return yield* Effect.scopedWith((commandScope) =>
    runSshCommandInScope(target, input, commandScope),
  ).pipe(
    Effect.timeoutOption(Duration.millis(input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS)),
    Effect.flatMap((result) =>
      Option.match(result, {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.gen(function* () {
            yield* Effect.logWarning("ssh.command.timedOut", {
              ...sshTargetLogFields(target),
              timeoutMs: input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS,
              remoteCommandArgs: input.remoteCommandArgs ?? [],
              preHostArgs: input.preHostArgs ?? [],
              hasStdin: input.stdin !== undefined,
            });
            return yield* new SshCommandError({
              command: ["ssh"],
              exitCode: null,
              stderr: "",
              message:
                "That computer did not answer over SSH in time. Check that it is on and reachable, then try again.",
            });
          }),
      }),
    ),
  );
});

export const resolveSshTarget = Effect.fn("ssh/command.resolveSshTarget")(function* (
  alias: string,
): Effect.fn.Return<
  DesktopSshEnvironmentTarget,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const trimmedAlias = alias.trim();
  if (trimmedAlias.length === 0) {
    return yield* new SshInvalidTargetError({ message: "Enter the SSH host." });
  }

  yield* Effect.logDebug("ssh.target.resolve.start", { alias: trimmedAlias });
  return yield* runSshCommand(
    {
      alias: trimmedAlias,
      hostname: trimmedAlias,
      username: null,
      port: null,
    },
    { preHostArgs: ["-G"] },
  ).pipe(
    Effect.map((result) => parseSshResolveOutput(trimmedAlias, result.stdout)),
    Effect.tap((target) =>
      Effect.logDebug("ssh.target.resolve.succeeded", sshTargetLogFields(target)),
    ),
    Effect.catch((cause) =>
      Effect.logDebug("ssh.target.resolve.fallback", { alias: trimmedAlias, cause }).pipe(
        Effect.as({
          alias: trimmedAlias,
          hostname: trimmedAlias,
          username: null,
          port: null,
        }),
      ),
    ),
  );
});
