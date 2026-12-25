import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { runSignInTerminal } from "@t3tools/provider-core/server/signInTerminal";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const LOGIN_PROMPT = /Log in with your Meta account: approve a code in your browser\./i;

/** Muse may write progress lines before or between the link and the code. */
export function parseMuseDeviceCode(output: string) {
  // oxlint-disable-next-line eslint/no-control-regex -- Strip CLI color before matching the prompt.
  const text = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const prompt = LOGIN_PROMPT.exec(text);
  if (!prompt) return undefined;
  const instructions = text.slice(prompt.index + prompt[0].length);
  const link = /https:\/\/[^\s<>"'`]+/i.exec(instructions)?.[0]?.replace(/[.,;)]+$/, "");
  if (!link || link.length > 4096) return undefined;
  const url = URL.parse(link);
  if (!url || url.protocol !== "https:" || url.username || url.password) return undefined;
  const code =
    /^[ \t]*(?:(?:enter|use)(?: this| the)? )?(?:(?:user|device|verification) )?code(?:[ \t]*:[ \t]*|[ \t]+)[\x60'"]?([A-Z0-9]{4,12}(?:-[A-Z0-9]{2,12}){0,3})[\x60'"]?[ \t]*\r?$/im.exec(
      instructions,
    )?.[1] ??
    /^[ \t]*([A-Z0-9]{2,12}(?:-[A-Z0-9]{2,12}){1,3}|[A-Z0-9]{6,12})[ \t]*\r?$/m.exec(
      instructions,
    )?.[1];
  if (!code) return undefined;
  return { url: url.href, userCode: code };
}

export const makeMuseAuth = Effect.fn("makeMuseAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly authPath: string;
  readonly checkCanSignIn: Effect.Effect<boolean>;
  readonly refresh: Effect.Effect<unknown>;
  readonly timeoutMs?: number;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const problem = (detail: string, operation = "start") =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const failed = () => problem("Muse could not finish signing in.");
  const unsupportedLogout = Effect.fail(
    problem("Sign out using the Muse CLI on this computer.", "logout"),
  );
  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `muse:${options.authPath}` },
    methods: Effect.succeed([
      { id: "meta", type: "agent", name: "Sign in with Meta", description: null },
    ]),
    cancelWhenUnobserved: true,
    timeoutMessage: "Muse sign-in timed out.",
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    logout: unsupportedLogout,
    authenticate: (_, context) =>
      Effect.gen(function* () {
        const firstOutput = yield* Deferred.make<void>();
        const deviceCode =
          yield* Deferred.make<NonNullable<ReturnType<typeof parseMuseDeviceCode>>>();
        let output = "";
        let foundCode = false;
        const onOutput = (chunk: string) => {
          if (!chunk || foundCode) return;
          Deferred.doneUnsafe(firstOutput, Effect.void);
          output = (output + chunk).slice(-8192);
          const complete = output.lastIndexOf("\n");
          if (complete === -1) return;
          const code = parseMuseDeviceCode(output.slice(0, complete + 1));
          if (!code) return;
          output = "";
          foundCode = true;
          Deferred.doneUnsafe(deviceCode, Effect.succeed(code));
        };
        const run = Effect.gen(function* () {
          yield* Deferred.await(deviceCode).pipe(
            Effect.flatMap((code) =>
              context.setInteraction({ type: "deviceCode", id: context.flowId, ...code }),
            ),
            Effect.forkScoped,
          );
          const spawn = yield* resolveSpawnCommand(options.binaryPath, ["login"], {
            env: options.environment,
          }).pipe(Effect.mapError(failed));
          if (Option.isSome(pty)) {
            const result = yield* runSignInTerminal({
              pty: pty.value,
              instanceId: options.instanceId,
              command: spawn.shell ? (options.environment.ComSpec ?? "cmd.exe") : spawn.command,
              args: spawn.shell ? ["/d", "/s", "/c", spawn.command] : spawn.args,
              cwd: options.cwd,
              env: options.environment,
              context: {
                setInteraction: (interaction, respond) =>
                  Effect.suspend(() =>
                    foundCode ? Effect.void : context.setInteraction(interaction, respond),
                  ),
              },
              onOutput,
              showTerminal: Deferred.await(firstOutput).pipe(
                Effect.andThen(Effect.sleep("8 seconds")),
                Effect.flatMap(() => (foundCode ? Effect.never : Effect.void)),
              ),
            });
            return result.exitCode;
          }

          const child = yield* spawner
            .spawn(
              ChildProcess.make(spawn.command, spawn.args, {
                shell: spawn.shell,
                env: options.environment,
                extendEnv: false,
                cwd: options.cwd,
                forceKillAfter: "2 seconds",
              }),
            )
            .pipe(Effect.mapError(failed));
          const [exitCode] = yield* Effect.all(
            [
              child.exitCode,
              child.all.pipe(
                Stream.decodeText(),
                Stream.runForEach((chunk) => Effect.sync(() => onOutput(chunk))),
              ),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.mapError(failed));
          return exitCode;
        });
        const noOutput = Deferred.await(firstOutput).pipe(
          Effect.timeoutOption("20 seconds"),
          Effect.flatMap((printed) =>
            Option.isNone(printed)
              ? Effect.fail(problem("Muse did not show a sign-in code. Start sign-in again."))
              : Effect.never,
          ),
        );
        const exitCode = yield* Effect.raceFirst(run, noOutput).pipe(Effect.scoped);
        if (exitCode !== 0) return yield* failed();
        yield* context.verifying;
        yield* options.refresh;
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  });
  return {
    ...controller,
    start: (...input: Parameters<typeof controller.start>) =>
      options.checkCanSignIn.pipe(
        Effect.flatMap((allowed) =>
          allowed
            ? controller.start(...input)
            : Effect.fail(problem("You cannot sign in to Muse Code for this account here.")),
        ),
      ),
    logout: () => unsupportedLogout,
  };
});
