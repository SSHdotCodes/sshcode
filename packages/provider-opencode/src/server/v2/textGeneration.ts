/**
 * Text generation on an OpenCode 2 server. Both of its `generate` endpoints
 * answer 403 on OpenCode's free tier ("free tier can only be used from within
 * OpenCode"), so each request runs as a prompt in a temporary session, as 1.x
 * does, and the session is removed afterwards.
 *
 * @module textGeneration/OpenCode2TextGeneration
 */
import { AbsolutePath, Location, Model, Provider, Session } from "@opencode/client/effect";
import { TextGenerationError } from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

const isTextGenerationError = Schema.is(TextGenerationError);

/** A generation that takes this long is stuck; its session is stopped and removed. */
const GENERATION_TIMEOUT = "3 minutes";

/**
 * Nothing in a text generation needs a tool, so every tool asks and T3 is not
 * there to answer. Denying `shell` or `read` outright gets the whole session
 * refused on OpenCode's free models, and an ask that is never answered would
 * hang, so asks are rejected as they arrive.
 */
const GENERATION_PERMISSIONS = [{ action: "*", resource: "*", effect: "ask" }] as const;

const LIMIT_TYPES = new Set([
  "provider.rate-limit",
  "provider.go-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
]);

const failedExecutionDetail = (error: {
  readonly type: string;
  readonly status?: number | undefined;
}) => {
  if (error.type === "provider.free-limit") {
    return "OpenCode's free usage limit was reached. Connect a provider in OpenCode or switch models.";
  }
  if (
    error.type === "provider.auth" ||
    error.type === "provider.go-access" ||
    error.status === 401 ||
    error.status === 403
  ) {
    return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
  }
  if (error.status === 402)
    return "The provider needs an available balance. Check billing in OpenCode.";
  if (LIMIT_TYPES.has(error.type) || error.type === "provider.quota" || error.status === 429) {
    return "The model provider's usage or rate limit was reached. Try again later.";
  }
  if (error.type === "provider.no-route") {
    return "The selected model is not available. Choose another model.";
  }
  if (error.type === "aborted") return "OpenCode stopped before it was done. Try again.";
  if (error.status !== undefined) {
    return `The model provider failed the request (HTTP ${error.status}).`;
  }
  return "OpenCode could not write this text. Try again.";
};

/** How a generation ended. A failure's cause is the provider's own error, kept out of `detail`. */
type Outcome =
  | { readonly _tag: "text"; readonly text: string }
  | {
      readonly _tag: "failed";
      readonly detail: string;
      readonly cause?: unknown;
      readonly retry?: boolean;
    };

const attempt = (
  connection: OpenCode2Server.OpenCode2Connection,
  input: TextGenerationOperations.Request<Schema.Top>,
  waitForDiscovery: boolean,
) =>
  Effect.gen(function* () {
    const { resolveAttachmentPath } = yield* ProviderHost.ProviderHost;
    const { client } = connection;
    const parsed = OpenCodeRuntime.parseOpenCodeModelSlug(input.modelSelection.model);
    if (parsed === null) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: "This OpenCode model has no provider in its name. Pick another one in Settings.",
      });
    }
    const variant = getModelSelectionStringOptionValue(input.modelSelection, "variant");
    const catalogChanged = yield* Deferred.make<void>();
    let stepStarted = false;
    const outcome = yield* Deferred.make<Outcome>();
    let sessionId: string | undefined;
    const texts = new Map<string, string>();
    // Subscribed first: the stream is volatile, and the reply arrives on it.
    const events = yield* connection.events;
    yield* events.pipe(
      Stream.runForEach((event) => {
        if (event.type === "model.updated") {
          const directory = event.location?.directory;
          if (directory === undefined || directory === input.cwd) {
            return Deferred.succeed(catalogChanged, undefined);
          }
          return Effect.void;
        }
        // An execution end a newer server sent in a shape this build cannot
        // read still ends the generation, as it ends a turn in the adapter.
        if (event.type === "unreadable.execution.ended") {
          if (event.sessionID !== sessionId) return Effect.void;
          return Deferred.succeed(
            outcome,
            event.executionType === "session.execution.succeeded"
              ? { _tag: "text", text: [...texts.values()].join("\n").trim() }
              : {
                  _tag: "failed",
                  detail: "OpenCode's answer could not be read. Update SSHCode, then try again.",
                  cause: event,
                },
          );
        }
        if (
          sessionId === undefined ||
          !("data" in event) ||
          !("sessionID" in event.data) ||
          event.data.sessionID !== sessionId
        ) {
          return Effect.void;
        }
        switch (event.type) {
          case "session.step.started":
            stepStarted = true;
            return Effect.void;
          case "session.text.ended":
            texts.set(`${event.data.assistantMessageID}:${event.data.ordinal}`, event.data.text);
            return Effect.void;
          case "permission.asked":
            return client.permission
              .reply({
                sessionID: event.data.sessionID,
                requestID: event.data.id,
                decision: "reject",
                message: "Tools are not available while generating text.",
              })
              .pipe(Effect.ignore({ log: true }));
          case "session.execution.succeeded":
            return Deferred.succeed(outcome, {
              _tag: "text",
              text: [...texts.values()].join("\n").trim(),
            });
          case "session.execution.failed": {
            const { error } = event.data;
            const missingModel =
              error.type === "provider.no-route" &&
              error.status === undefined &&
              error.message === `Model unavailable: ${parsed.providerID}/${parsed.modelID}`;
            return Deferred.succeed(outcome, {
              _tag: "failed",
              detail: missingModel
                ? "This OpenCode model is not available. Try again, or pick another one."
                : failedExecutionDetail(error),
              cause: error,
              retry: waitForDiscovery && missingModel && !stepStarted && texts.size === 0,
            });
          }
          case "session.execution.interrupted":
            return Deferred.succeed(outcome, {
              _tag: "failed",
              detail: "OpenCode stopped before it was done. Try again.",
            });
          default:
            return Effect.void;
        }
      }),
      // The reply only arrives on this stream, so a lost stream ends the wait.
      Effect.exit,
      Effect.flatMap((exit) =>
        Deferred.succeed(outcome, {
          _tag: "failed",
          detail: "The connection to OpenCode was lost. Try again.",
          cause: exit,
        }),
      ),
      Effect.forkScoped,
    );
    const session = yield* client.session.create({
      title: `SSHCode ${input.operation}`,
      location: Location.PublicRef.make({ directory: AbsolutePath.make(input.cwd) }),
      model: Model.Ref.make({
        providerID: Provider.ID.make(parsed.providerID),
        id: Model.ID.make(parsed.modelID),
        ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
      }),
      permissions: GENERATION_PERMISSIONS,
    });
    sessionId = session.id;
    yield* Effect.addFinalizer(() =>
      client.session
        .remove({ sessionID: session.id })
        .pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: true })),
    );
    yield* Effect.addFinalizer((exit) =>
      Exit.hasInterrupts(exit)
        ? client.session
            .interrupt({ sessionID: Session.ID.make(session.id) })
            .pipe(Effect.timeout("5 seconds"), Effect.ignore)
        : Effect.void,
    );
    const images = (input.attachments ?? []).flatMap((attachment) => {
      if (attachment.type !== "image") return [];
      const path = resolveAttachmentPath(attachment);
      return path === null ? [] : [{ uri: `file://${path}`, name: attachment.name }];
    });
    // Discovery can finish before the rejection reaches us. Bound the wait
    // from the prompt and never replay on a timer alone.
    const discovery = waitForDiscovery
      ? yield* Deferred.await(catalogChanged).pipe(
          Effect.timeoutOption("3 seconds"),
          Effect.forkScoped,
        )
      : undefined;
    yield* client.session.prompt({
      sessionID: session.id,
      text: input.prompt,
      ...(images.length === 0 ? {} : { files: images }),
    });
    const result = yield* Deferred.await(outcome);
    if (result._tag === "failed" && result.retry && discovery) {
      return { ...result, retry: Option.isSome(yield* Fiber.join(discovery)) };
    }
    return result;
  }).pipe(Effect.scoped);

const runOnServer = (
  connection: OpenCode2Server.OpenCode2Connection,
  input: TextGenerationOperations.Request<Schema.Top>,
) =>
  Effect.gen(function* () {
    const first = yield* attempt(connection, input, !connection.external);
    const result =
      first._tag === "failed" && first.retry ? yield* attempt(connection, input, false) : first;
    if (result._tag === "failed") {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: result.detail,
        ...(result.cause === undefined ? {} : { cause: result.cause }),
      });
    }
    if (result.text.length === 0) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: "OpenCode gave an empty answer. Try again.",
      });
    }
    return result.text;
  }).pipe(
    Effect.timeoutOrElse({
      duration: GENERATION_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new TextGenerationError({
            operation: input.operation,
            detail: "OpenCode did not finish in time. Try again.",
          }),
        ),
    }),
  );

/** Text generation for an instance whose server is OpenCode 2. */
export const make = Effect.fn("OpenCode2TextGeneration.make")(function* () {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const host = yield* ProviderHost.ProviderHost;
  const run: TextGenerationOperations.Runner = (input) =>
    server
      .withConnection((connection) => runOnServer(connection, input))
      .pipe(
        Effect.provideService(ProviderHost.ProviderHost, host),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: input.operation,
                detail: "OpenCode could not write this text. Try again.",
                cause,
              }),
        ),
        Effect.flatMap((raw) => TextGenerationOperations.decodeJsonReply(input, "OpenCode", raw)),
      );
  return TextGenerationOperations.fromRunner(
    "OpenCode2TextGeneration",
    TextGenerationOperations.withoutInvestigation("OpenCode", run),
  );
});
