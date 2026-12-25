import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as OpenCode2AdapterV2Testkit from "../orchestration-v2/Adapters/OpenCode2AdapterV2.testkit.ts";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as OpenCode2TextGeneration from "@t3tools/provider-opencode/server/v2/textGeneration";
import { OPENCODE2_TITLE_GENERATION } from "./OpenCode2TextGeneration.fixture.ts";

const layer = TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layer)("OpenCode2TextGeneration", (it) => {
  it.effect("generates a title in a temporary session on the free tier and removes it", () =>
    Effect.gen(function* () {
      const server = yield* OpenCode2AdapterV2Testkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation",
        entries: [...OPENCODE2_TITLE_GENERATION, { type: "runtime_exit", status: "success" }],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const title = yield* textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "fix the login redirect loop after oauth",
        modelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/big-pickle",
        },
      });
      assert.equal(title.title, "Fix OAuth Login Redirect Loop");
    }).pipe(Effect.scoped),
  );

  it.effect("fails at once when the event stream drops before the reply", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterV2Testkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_stream_lost",
        entries: [
          subscribe!,
          connected!,
          create!,
          created!,
          {
            type: "expect_outbound",
            frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.response",
              operation: "session.prompt",
              data: {
                data: {
                  id: "msg_1",
                  sessionID: sessionId,
                  time: { created: 1 },
                  type: "user",
                  payload: { text: "t" },
                  delivery: "steer",
                },
              },
            },
          },
          // The server goes away before the reply; the temporary session is still removed.
          { type: "runtime_exit", status: "success" },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.timeout("10 seconds"));
      assert.equal(failure._tag, "TextGenerationError");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a provider's own error message out of the caller-visible detail", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      // The spike's `text_generation` recording: a deny-all session is refused this way.
      const refusal = {
        type: "provider.auth",
        message:
          "Error from provider (Console): OpenCode's free tier can only be used from within OpenCode",
        status: 403,
      };
      const server = yield* OpenCode2AdapterV2Testkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_refused",
        entries: [
          subscribe!,
          connected!,
          create!,
          created!,
          {
            type: "expect_outbound",
            frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.response",
              operation: "session.prompt",
              data: {
                data: {
                  id: "msg_1",
                  sessionID: sessionId,
                  time: { created: 1 },
                  type: "user",
                  payload: { text: "t" },
                  delivery: "steer",
                },
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0eb7f9ae0001VCNDHVLnqTfoPG",
                created: 1790657403616,
                type: "session.execution.failed",
                data: { sessionID: sessionId, error: refusal },
                durable: { aggregateID: sessionId, seq: 7, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip);
      assert.match(failure.detail, /sign-in/iu);
      assert.notInclude(failure.detail, refusal.message);
      assert.deepEqual(failure.cause, refusal);
    }).pipe(Effect.scoped),
  );

  it.effect("ends at once on an execution end this build cannot decode", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterV2Testkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_unreadable_end",
        entries: [
          subscribe!,
          connected!,
          create!,
          created!,
          {
            type: "expect_outbound",
            frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.response",
              operation: "session.prompt",
              data: {
                data: {
                  id: "msg_1",
                  sessionID: sessionId,
                  time: { created: 1 },
                  type: "user",
                  payload: { text: "t" },
                  delivery: "steer",
                },
              },
            },
          },
          // A reason added after 2.0.18: the full schema rejects the frame.
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0eb7f9ae0001VCNDHVLnqTfoPG",
                created: 1790657403616,
                type: "session.execution.interrupted",
                data: { sessionID: sessionId, reason: "budget" },
                durable: { aggregateID: sessionId, seq: 7, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.timeout("10 seconds"));
      assert.equal(failure._tag, "TextGenerationError");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts and removes a temporary generation if OpenCode never answers the prompt",
    () =>
      Effect.gen(function* () {
        const prompted = yield* Deferred.make<void>();
        const sessionID = "ses_f0ec85cf6ffebfalpvV2E9nocu";
        const prompt = OPENCODE2_TITLE_GENERATION.findIndex(
          (entry) => "label" in entry && entry.label === "session.prompt",
        );
        const server = yield* OpenCode2AdapterV2Testkit.replayServer(
          {
            provider: "opencode",
            protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
            version: "2.0.18",
            scenario: "opencode2_title_generation_timeout",
            entries: [
              ...OPENCODE2_TITLE_GENERATION.slice(0, prompt + 1),
              {
                type: "emit_inbound",
                frame: { type: "sdk.response", operation: "session.prompt", data: "<hang>" },
              },
              {
                type: "expect_outbound",
                frame: { type: "session.interrupt", input: { sessionID } },
              },
              {
                type: "emit_inbound",
                frame: {
                  type: "sdk.response",
                  operation: "session.interrupt",
                  data: { interrupted: true },
                },
              },
              ...OPENCODE2_TITLE_GENERATION.slice(-2),
              { type: "runtime_exit", status: "success" },
            ],
          },
          { onPrompt: () => Deferred.doneUnsafe(prompted, Effect.void) },
        );
        const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, server),
        );
        const pending = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "fix the login redirect loop after oauth",
            modelSelection: {
              instanceId: ProviderInstanceId.make("opencode"),
              model: "opencode/big-pickle",
            },
          })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(prompted);
        yield* TestClock.adjust("3 minutes");
        assert.match((yield* Fiber.join(pending)).detail, /did not finish/iu);
      }),
  );

  it.effect.each([
    "discovered",
    "still missing",
    "already started",
    "other directory",
    "external",
    "other route",
    "free limit",
  ] as const)(
    "only retries a missing model before execution after a catalog update (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const failedAttempt = (afterStep: boolean) => {
          const label = afterStep ? "session.step.started" : "session.execution.started";
          const started = OPENCODE2_TITLE_GENERATION.findIndex(
            (entry) => "label" in entry && entry.label === label,
          );
          const sessionID = "ses_f0ec85cf6ffebfalpvV2E9nocu";
          const error =
            scenario === "free limit"
              ? { type: "provider.free-limit", message: "Free usage limit reached.", status: 429 }
              : scenario === "other route"
                ? { type: "provider.no-route", message: "Model unavailable: private/other" }
                : { type: "provider.no-route", message: "Model unavailable: opencode/big-pickle" };
          return [
            ...OPENCODE2_TITLE_GENERATION.slice(0, started + 1),
            {
              type: "emit_inbound",
              frame: {
                type: "sdk.event",
                event: {
                  id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                  created: 1790753352142,
                  type: "session.execution.failed",
                  data: { sessionID, error },
                  durable: { aggregateID: sessionID, seq: afterStep ? 6 : 3, version: 1 },
                },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                type: "sdk.event",
                event: {
                  id: "evt_0f137a9ce001qLIAQz6psEXDM5",
                  created: 1790753352143,
                  type: "model.updated",
                  location: {
                    directory: scenario === "other directory" ? "/unrelated" : process.cwd(),
                  },
                  data: {},
                },
              },
            },
            ...OPENCODE2_TITLE_GENERATION.slice(-2),
          ] as const;
        };
        const retry =
          scenario === "discovered"
            ? OPENCODE2_TITLE_GENERATION
            : scenario === "still missing"
              ? failedAttempt(false)
              : [];
        const prompted = yield* Deferred.make<void>();
        const server = yield* OpenCode2AdapterV2Testkit.replayServer(
          {
            provider: "opencode",
            protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
            version: "2.0.18",
            scenario: "opencode2_title_generation_failed",
            entries: [
              ...failedAttempt(scenario === "already started"),
              ...retry,
              { type: "runtime_exit", status: "success" },
            ],
          },
          {
            external: scenario === "external",
            onPrompt: () => Deferred.doneUnsafe(prompted, Effect.void),
          },
        );
        const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, server),
        );
        const generation = textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        });
        if (scenario === "discovered") {
          assert.equal((yield* generation).title, "Fix OAuth Login Redirect Loop");
        } else {
          const pending = yield* generation.pipe(Effect.flip, Effect.forkScoped);
          if (scenario === "other directory") {
            yield* Deferred.await(prompted);
            yield* TestClock.adjust("3 seconds");
          }
          const failure = yield* Fiber.join(pending);
          if (scenario === "free limit") {
            assert.match(failure.detail, /usage limit/iu);
          } else {
            assert.equal(
              failure.detail,
              scenario === "other route"
                ? "The selected model is not available. Choose another model."
                : "This OpenCode model is not available. Try again, or pick another one.",
            );
          }
        }
      }),
  );

  it.effect.each([
    { type: "provider.free-limit", status: 429, hint: /free usage limit/iu },
    { type: "provider.quota", status: 402, hint: /billing/iu },
    { type: "provider.rate-limit", status: 429, hint: /rate limit/iu },
    { type: "provider.no-route", status: 404, hint: /another model/iu },
    { type: "provider", status: 504, hint: /HTTP 504/iu },
  ])("explains a $type generation failure without echoing private text", ({ type, status, hint }) =>
    Effect.gen(function* () {
      const started = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.execution.started",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterV2Testkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_free_limit",
        entries: [
          ...OPENCODE2_TITLE_GENERATION.slice(0, started + 1),
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                created: 1790753352142,
                type: "session.execution.failed",
                data: {
                  sessionID: sessionId,
                  error: {
                    type,
                    status,
                    message: "PRIVATE_PROVIDER_DETAIL",
                  },
                },
                durable: { aggregateID: sessionId, seq: 3, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip);
      assert.match(failure.detail, hint);
      assert.notInclude(failure.detail, "PRIVATE_PROVIDER_DETAIL");
    }),
  );
});
