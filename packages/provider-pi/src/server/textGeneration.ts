/**
 * PiTextGeneration — commit messages, PR content, branch names, and thread
 * titles generated through an ephemeral `pi --mode rpc --no-session` process.
 * No session file is written; the user's Pi configuration (default model,
 * auth, custom providers) still applies.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { TextGenerationError } from "@t3tools/contracts";
import { PI_FLAVOR, STEP_CODE_FLAVOR, type PiFlavor } from "./flavor.ts";
import type { PiSettings } from "../settings.ts";

import {
  makePiRpcConnection,
  parsePiModelSlug,
  findReportedPiModel,
  isAmbiguousPiModel,
  piRecordField,
  piRecordString,
} from "./rpc.ts";
import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

const PI_TIMEOUT_MS = 180_000;

const isTextGenerationError = Schema.is(TextGenerationError);

export const makePiTextGeneration = Effect.fn("makePiTextGeneration")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  flavor: PiFlavor = PI_FLAVOR,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const runPiJson: TextGenerationOperations.Runner = (request) => {
    const { operation, cwd, prompt, modelSelection } = request;
    return Effect.gen(function* () {
      const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs, flavor);
      if (!resolvedLaunchArgs.ok) {
        return yield* new TextGenerationError({
          operation,
          detail: resolvedLaunchArgs.message,
        });
      }
      const launch = buildPiRpcLaunch({
        flavor,
        launchArgs: resolvedLaunchArgs.args,
        environment,
        mcpSession: undefined,
        extensionPath: undefined,
        ephemeral: true,
        // No user is present to answer a text-generation extension dialog.
        disableExtensions: true,
        // Background naming/content helpers must never mutate the workspace.
        disableTools: true,
      });
      const connection = yield* makePiRpcConnection({
        command: piSettings.binaryPath || flavor.command,
        // Extensions and tools are disabled because no user is present to
        // answer a dialog and background text generation is read-only. User
        // model config and auth still apply.
        args: launch.args,
        cwd,
        env: launch.env,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      if (modelSelection.model !== "default") {
        // `customModels` accepts arbitrary strings, so an unusable slug is
        // rejected rather than skipped: running Pi's default model here would
        // report success for a model the caller never asked for.
        const slug = modelSelection.model;
        const models = isAmbiguousPiModel(slug)
          ? piRecordField(
              yield* connection
                .request({ type: "get_available_models" })
                .pipe(Effect.orElseSucceed(() => undefined)),
              "models",
            )
          : undefined;
        const parsed =
          (Array.isArray(models) ? findReportedPiModel(slug, models) : undefined) ??
          parsePiModelSlug(slug, flavor === STEP_CODE_FLAVOR ? flavor.defaultProvider : undefined);
        if (parsed === null) {
          return yield* new TextGenerationError({
            operation,
            detail: `The ${flavor.label} model '${modelSelection.model}' has no provider in its name. Pick another one in Settings.`,
          });
        }
        yield* connection.request({
          type: "set_model",
          provider: parsed.provider,
          modelId: parsed.modelId,
        });
      }

      const accepted = yield* connection.request({ type: "prompt", message: prompt });
      if (piRecordField(accepted, "disposition") === "handled") {
        return yield* new TextGenerationError({
          operation,
          detail: `${flavor.label} handled the prompt without starting a reply.`,
        });
      }
      // get_last_assistant_text can return partial or earlier text. Wait for Pi's
      // own retries, then check the last attempt before using even valid JSON.
      let stopReason: string | undefined;
      while (true) {
        const event = yield* Queue.take(connection.events);
        if (
          event["type"] === "message_end" &&
          piRecordField(event["message"], "role") === "assistant"
        )
          stopReason = piRecordString(event["message"], "stopReason");
        if (event["type"] !== "agent_settled") continue;
        if (
          event["aborted"] === true ||
          event["failure"] != null ||
          stopReason === "length" ||
          stopReason === "error" ||
          stopReason === "aborted"
        ) {
          return yield* new TextGenerationError({
            operation,
            detail: `${flavor.label} did not finish the reply. Try again.`,
          });
        }
        break;
      }
      const data = yield* connection.request({ type: "get_last_assistant_text" });
      const text =
        typeof data === "object" &&
        data !== null &&
        typeof (data as { text?: unknown }).text === "string"
          ? (data as { text: string }).text.trim()
          : "";
      if (!text) {
        return yield* new TextGenerationError({
          operation,
          detail: `${flavor.label} gave an empty answer. Try again.`,
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, flavor.label, text);
    }).pipe(
      Effect.timeoutOption(PI_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: `${flavor.label} took too long to answer. Try again.`,
              }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
      Effect.mapError((cause) =>
        isTextGenerationError(cause)
          ? cause
          : new TextGenerationError({
              operation,
              detail: `${flavor.label} could not write this text. Try again.`,
              cause,
            }),
      ),
      Effect.scoped,
    );
  };

  return TextGenerationOperations.fromRunner(
    "PiTextGeneration",
    TextGenerationOperations.withoutInvestigation(flavor.label, runPiJson),
  );
});
