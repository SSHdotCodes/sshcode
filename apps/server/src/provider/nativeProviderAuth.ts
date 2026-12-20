import {
  ProviderSetupError,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import {
  runSignInTerminal,
  signInCredentialFingerprint,
} from "@t3tools/provider-core/server/signInTerminal";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Crypto from "effect/Crypto";
import * as FileSystem from "effect/FileSystem";

export const makeNativeProviderAuth = Effect.fn("makeNativeProviderAuth")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly name: "Claude" | "Codex";
  readonly bindingKey: string;
  readonly credentialFile: string;
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly manualCommand: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly refresh: Effect.Effect<Pick<ServerProvider, "auth">>;
}) {
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const fs = yield* FileSystem.FileSystem;
  const crypto = yield* Crypto.Crypto;
  const problem = (detail: string, operation = "start") =>
    new ProviderSetupError({ instanceId: input.instanceId, operation, detail });
  const incomplete = () => problem(`${input.name} could not finish signing in.`);
  return yield* ProviderAuthFlow.make({
    instanceId: input.instanceId,
    credentialBinding: { owner: "provider", key: input.bindingKey },
    methods: Effect.succeed([
      { id: "native", type: "agent", name: `Sign in with ${input.name}`, description: null },
    ]),
    cancelWhenUnobserved: true,
    logout: Effect.fail(
      problem(`Sign out using the ${input.name} CLI on this computer.`, "logout"),
    ),
    authenticate: (_, context) =>
      Effect.gen(function* () {
        if (Option.isNone(pty))
          return yield* problem(
            `Run \`${input.manualCommand}\` in a terminal on this computer, then come back.`,
          );
        const spawn = yield* resolveSpawnCommand(input.binaryPath, input.args, {
          env: input.environment,
        }).pipe(Effect.mapError(incomplete));
        const fingerprint = signInCredentialFingerprint(input.credentialFile).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.mapError(incomplete),
        );
        const before = yield* fingerprint;
        const result = yield* runSignInTerminal({
          pty: pty.value,
          instanceId: input.instanceId,
          command: spawn.command,
          args: spawn.args,
          cwd: input.cwd,
          env: input.environment,
          context,
        }).pipe(Effect.scoped);
        if (result.exitCode !== 0) return yield* incomplete();
        const after = yield* fingerprint;
        if (after === null || after === before) return yield* incomplete();
        yield* context.verifying;
        const refreshed = yield* input.refresh;
        if (refreshed.auth.status !== "authenticated") return yield* incomplete();
      }),
  });
});
