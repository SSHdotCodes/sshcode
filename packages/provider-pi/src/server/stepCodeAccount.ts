import {
  ProviderSetupError,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { runSignInTerminal } from "@t3tools/provider-core/server/signInTerminal";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeUtil from "node:util";
import { makePiRpcConnection, piRecordField, piRecordString } from "./rpc.ts";
import { stepCodeQuietEnvironment } from "./flavor.ts";

interface StepCodeAccountOptions {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
}

const decodeAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      provider: Schema.Literal("step"),
      status: Schema.Literals(["ready", "not_ready", "invalid"]),
    }),
  ),
);

const runStepAccountCommand = Effect.fnUntraced(function* (
  options: StepCodeAccountOptions,
  args: ReadonlyArray<string>,
) {
  const environment = stepCodeQuietEnvironment(options.environment);
  const command = yield* resolveSpawnCommand(options.binaryPath, args, { env: environment });
  return yield* spawnAndCollect(
    options.binaryPath,
    ChildProcess.make(command.command, command.args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: environment,
      shell: command.shell,
    }),
  );
});

export const checkStepCodeAuth = Effect.fn("checkStepCodeAuth")(function* (
  options: StepCodeAccountOptions,
): Effect.fn.Return<ServerProvider["auth"], never, ChildProcessSpawner.ChildProcessSpawner> {
  const output = yield* runStepAccountCommand(options, [
    "auth",
    "check",
    "--provider",
    "step",
    "--json",
    "--no-update-check",
  ]).pipe(Effect.timeoutOption("8 seconds"), Effect.orElseSucceed(Option.none));
  const parsed = Option.flatMap(output, (value) => decodeAuthCheck(value.stdout.trim()));
  const status = Option.getOrUndefined(parsed)?.status;
  if (status === "ready" && Option.getOrUndefined(output)?.code === 0) {
    return { status: "authenticated", canLogout: false };
  }
  return {
    status: status === "not_ready" || status === "invalid" ? "unauthenticated" : "unknown",
    canLogout: false,
  };
});

export function parseStepCodeAccount(output: string, checkedAt: string) {
  const plain = NodeUtil.stripVTControlCharacters(output);
  const plan = /^Plan · ([^\r\n]+)/m.exec(plain)?.[1]?.trim();
  // The CLI substitutes the quota family or "Name unavailable" for an unnamed plan.
  const planLabel =
    plan && !/^(?:CODING|TOKEN|NONE|Name unavailable)$/.test(plan) ? plan : undefined;
  const matches = Array.from(
    plain.matchAll(
      /^Subscription Credits:[ \t]+\[[^\r\n\]]+\][ \t]+(\d{1,3}(?:\.\d+)?)% left[ \t]*\r?$/gm,
    ),
  );
  const remaining = Number(matches[0]?.[1]);
  // Step displays a rounded percentage and may print stale cached data when offline.
  if (
    matches.length !== 1 ||
    !Number.isFinite(remaining) ||
    remaining > 100 ||
    !/^Updated /m.test(plain)
  ) {
    return {
      planLabel,
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
    };
  }
  return {
    planLabel,
    usageLimits: makeUsageLimits({
      checkedAt,
      windows: [
        {
          id: "subscription",
          kind: "monthly",
          label: "Monthly credits",
          usedPercent: Math.round((100 - remaining) * 100) / 100,
        },
      ],
    }),
  };
}

export const readStepCodeAccount = Effect.fn("readStepCodeAccount")(function* (
  options: StepCodeAccountOptions,
  checkedAt: string,
) {
  const unavailable = {
    planLabel: undefined,
    usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
  };
  const reading = yield* Effect.gen(function* () {
    // Print mode may keep running after writing its result. RPC lets us close
    // the ephemeral process as soon as the account result reaches the client.
    const connection = yield* makePiRpcConnection({
      command: options.binaryPath,
      args: ["--mode", "rpc", "--no-update-check", "--no-session", "--no-approve", "--no-tools"],
      cwd: options.cwd,
      env: stepCodeQuietEnvironment(options.environment),
    });
    const commands = piRecordField(yield* connection.request({ type: "get_commands" }), "commands");
    if (
      !Array.isArray(commands) ||
      !commands.some((cmd) => piRecordString(cmd, "name") === "usage")
    ) {
      return unavailable;
    }
    yield* connection.request({ type: "prompt", message: "/usage account" });
    while (true) {
      const event = yield* Queue.take(connection.events);
      if (event["type"] !== "extension_ui_request" || event["method"] !== "notify") continue;
      const text = piRecordString(event, "message");
      if (text && NodeUtil.stripVTControlCharacters(text).startsWith("Usage\n")) {
        return parseStepCodeAccount(text, checkedAt);
      }
    }
  }).pipe(Effect.scoped, Effect.timeoutOption("15 seconds"), Effect.orElseSucceed(Option.none));
  return Option.getOrElse(reading, () => unavailable);
});

export const makeStepCodeAuth = Effect.fn("makeStepCodeAuth")(function* (
  options: StepCodeAccountOptions & {
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string;
    readonly authPath: string;
    readonly checkCanSignIn: Effect.Effect<boolean>;
    readonly refresh: Effect.Effect<Pick<ServerProvider, "auth">>;
  },
) {
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const problem = (detail: string, operation = "start") =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const incomplete = "Step Code did not finish sign-in. Start sign-in again.";
  const unsupportedLogout = Effect.fail(
    problem("Sign out using the Step Code CLI on this computer.", "logout"),
  );
  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `stepCode:${options.authPath}` },
    methods: Effect.succeed([
      { id: "step", type: "agent", name: "Sign in with Step", description: null },
    ]),
    cancelWhenUnobserved: true,
    timeoutMessage: "Step Code sign-in timed out.",
    logout: unsupportedLogout,
    authenticate: (_, context) =>
      Effect.gen(function* () {
        if (Option.isNone(pty)) {
          return yield* problem("Run `step login` in a terminal on this computer, then come back.");
        }
        // Top-level login rejects the general --no-update-check flag. The
        // environment disables that check, and --no-browser works remotely.
        const environment = stepCodeQuietEnvironment(options.environment);
        const spawn = yield* resolveSpawnCommand(options.binaryPath, ["login", "--no-browser"], {
          env: environment,
        });
        const result = yield* runSignInTerminal({
          pty: pty.value,
          instanceId: options.instanceId,
          command: spawn.shell ? (options.environment.ComSpec ?? "cmd.exe") : spawn.command,
          args: spawn.shell ? ["/d", "/s", "/c", spawn.command] : spawn.args,
          cwd: options.cwd,
          env: environment,
          context,
        }).pipe(Effect.scoped);
        if (result.exitCode !== 0) return yield* problem(incomplete);
        yield* context.verifying;
        if ((yield* options.refresh).auth.status !== "authenticated")
          return yield* problem(incomplete);
      }),
  });
  return {
    ...controller,
    start: (...args: Parameters<typeof controller.start>) =>
      options.checkCanSignIn.pipe(
        Effect.flatMap((allowed) =>
          allowed
            ? controller.start(...args)
            : Effect.fail(problem("You cannot sign in to Step Code for this account here.")),
        ),
      ),
    logout: () => unsupportedLogout,
  };
});
