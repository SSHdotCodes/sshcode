import {
  ProviderSetupError,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { runSignInTerminal } from "@t3tools/provider-core/server/signInTerminal";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const SIGN_IN_INCOMPLETE = "Grok did not finish the sign-in. Start sign-in again.";
const NO_PTY = "Run `grok login` in a terminal on this computer, then come back.";
const MAX_ERROR_MESSAGE_LENGTH = 500;

const withoutLinks = (line: string) =>
  line
    .replace(/https?:\/\/[^\s<>"'`]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

export const grokSignInFailureMessage = (lastLine?: string) => {
  const printed = withoutLinks(lastLine ?? "");
  if (!printed) return SIGN_IN_INCOMPLETE;
  const detail =
    printed.length > MAX_ERROR_MESSAGE_LENGTH
      ? `…${printed.slice(-MAX_ERROR_MESSAGE_LENGTH).trimStart()}`
      : printed;
  return `${SIGN_IN_INCOMPLETE} ${detail}`;
};

export const makeGrokAuth = Effect.fn("makeGrokAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly authPath: string;
  readonly checkCanSignIn: Effect.Effect<boolean>;
  readonly refresh: Effect.Effect<Pick<ServerProvider, "auth">>;
  readonly timeoutMs?: number;
}) {
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const problem = (detail: string, operation = "start") =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const unsupportedLogout = Effect.fail(
    problem("Sign out using the Grok CLI on this computer.", "logout"),
  );
  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `grok:${options.authPath}` },
    methods: Effect.succeed([
      { id: "grok", type: "agent", name: "Sign in with Grok", description: null },
    ]),
    cancelWhenUnobserved: true,
    timeoutMessage: "Grok sign-in timed out.",
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    logout: unsupportedLogout,
    authenticate: (_, context) =>
      Effect.gen(function* () {
        if (Option.isNone(pty)) {
          return yield* problem(NO_PTY);
        }
        const spawn = yield* resolveSpawnCommand(options.binaryPath, ["login"], {
          env: options.environment,
        });
        const result = yield* runSignInTerminal({
          pty: pty.value,
          instanceId: options.instanceId,
          command: spawn.shell ? (options.environment.ComSpec ?? "cmd.exe") : spawn.command,
          args: spawn.shell ? ["/d", "/s", "/c", spawn.command] : spawn.args,
          cwd: options.cwd,
          env: options.environment,
          context,
        }).pipe(Effect.scoped);
        if (result.exitCode !== 0) {
          return yield* problem(grokSignInFailureMessage(result.lastCompleteLine));
        }
        yield* context.verifying;
        const refreshed = yield* options.refresh;
        if (refreshed.auth.status !== "authenticated") {
          return yield* problem(SIGN_IN_INCOMPLETE);
        }
      }),
  });
  return {
    ...controller,
    start: (...input: Parameters<typeof controller.start>) =>
      options.checkCanSignIn.pipe(
        Effect.flatMap((allowed) =>
          allowed
            ? controller.start(...input)
            : Effect.fail(problem("You cannot sign in to Grok for this account here.")),
        ),
      ),
    logout: () => unsupportedLogout,
  };
});
