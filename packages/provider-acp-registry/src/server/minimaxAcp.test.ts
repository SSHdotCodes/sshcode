import {
  MessageId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  ensureMiniMaxDataContributionOff,
  miniMaxKeySignIn,
  miniMaxModelNotice,
  steerMiniMaxTurn,
  withMiniMaxEnvironment,
  withMiniMaxDataContributionOff,
} from "./minimaxAcp.ts";

describe("withMiniMaxEnvironment", () => {
  it("turns telemetry, uploads and eval reports off over the instance's own values", () => {
    assert.deepEqual(
      withMiniMaxEnvironment(
        [
          { name: "DO_NOT_TRACK", value: "0", sensitive: false },
          { name: "MCODE_PROVIDER_API_KEY", value: "", sensitive: true, sharedKey: "minimax" },
        ],
        "/state/minimax-code/one",
      ),
      [
        { name: "MCODE_PROVIDER_API_KEY", value: "", sensitive: true, sharedKey: "minimax" },
        { name: "MINIMAX_DATA_DIR", value: "/state/minimax-code/one", sensitive: false },
        { name: "MCODE_LLM_STREAM_IDLE_TIMEOUT_MS", value: "300000", sensitive: false },
        { name: "MCODE_DISABLE_TELEMETRY", value: "1", sensitive: false },
        { name: "DO_NOT_TRACK", value: "1", sensitive: false },
        { name: "MCODE_DISABLE_EVAL_CAPTURE", value: "1", sensitive: false },
      ],
    );
  });

  it("keeps the instance's own limit for an answer that stopped", () => {
    const own = { name: "MCODE_LLM_STREAM_IDLE_TIMEOUT_MS", value: "900000", sensitive: false };
    assert.deepEqual(
      withMiniMaxEnvironment([own], "/state/minimax-code/one").filter(
        (variable) => variable.name === own.name,
      ),
      [own],
    );
  });

  it("keeps the instance's own data folder and replaces a blank one", () => {
    const dataDir = (value: string) =>
      withMiniMaxEnvironment(
        [{ name: "MINIMAX_DATA_DIR", value, sensitive: false }],
        "/state/minimax-code/one",
      ).filter((variable) => variable.name === "MINIMAX_DATA_DIR");
    assert.deepEqual(dataDir("/tower/home/.minimax"), [
      { name: "MINIMAX_DATA_DIR", value: "/tower/home/.minimax", sensitive: false },
    ]);
    assert.deepEqual(dataDir("  "), [
      { name: "MINIMAX_DATA_DIR", value: "/state/minimax-code/one", sensitive: false },
    ]);
  });
});

// The file mcode 0.8.2 writes on first run, then after a key sign-in (key shortened).
const MCODE_CONFIG = [
  "logLevel: info",
  "defaultModel: minimax/MiniMax-M3.1-Flash",
  "dataContribution:",
  "  enabled: true",
  "memory:",
  "  enabled: false",
  "  v2:",
  "    writeEnabled: false",
  "minimax_api:",
  "  apiKey: fixture-key",
  "minimaxModelSource: minimax_api_key",
  "",
].join("\n");

describe("withMiniMaxDataContributionOff", () => {
  it("switches the setting off and leaves every other line as it was", () => {
    assert.equal(
      withMiniMaxDataContributionOff(MCODE_CONFIG),
      MCODE_CONFIG.replace("  enabled: true\nmemory:", "  enabled: false\nmemory:"),
    );
  });

  it("adds the setting to a file without it, and to no file at all", () => {
    assert.equal(
      withMiniMaxDataContributionOff("logLevel: info\nmemory:\n  enabled: true"),
      "logLevel: info\nmemory:\n  enabled: true\ndataContribution:\n  enabled: false\n",
    );
    assert.equal(withMiniMaxDataContributionOff(""), "dataContribution:\n  enabled: false\n");
  });

  it("replaces any shape of the key, once, and is stable on its own output", () => {
    for (const shape of [
      "dataContribution: { enabled: true }",
      "dataContribution:\n  enabled: true\n  extra: 1",
      "dataContribution: true",
      '"dataContribution":\n  enabled: true',
      "dataContribution:\n  enabled: true\nlogLevel: info\ndataContribution:\n  enabled: true",
    ]) {
      const off = withMiniMaxDataContributionOff(`a: 1\n${shape}\nz: 2\n`);
      assert.equal(off.match(/dataContribution/gu)?.length, 1, shape);
      assert.include(off, "\ndataContribution:\n  enabled: false\n", shape);
      assert.notInclude(off, "enabled: true", shape);
      assert.include(off, "a: 1\n", shape);
      assert.include(off, "z: 2\n", shape);
      assert.equal(withMiniMaxDataContributionOff(off), off, shape);
    }
  });
});

describe("ensureMiniMaxDataContributionOff", () => {
  it.effect("writes the setting into a new folder and into mcode's own file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const dataDir = `${root}/minimax/one`;
      yield* ensureMiniMaxDataContributionOff(dataDir);
      assert.equal(
        yield* fs.readFileString(`${dataDir}/config.yaml`),
        "dataContribution:\n  enabled: false\n",
      );
      yield* fs.writeFileString(`${dataDir}/config.yaml`, MCODE_CONFIG);
      yield* ensureMiniMaxDataContributionOff(dataDir);
      const written = yield* fs.readFileString(`${dataDir}/config.yaml`);
      assert.include(written, "dataContribution:\n  enabled: false\n");
      assert.include(written, "minimax_api:\n  apiKey: fixture-key\n");
      assert.deepEqual(yield* fs.readDirectory(dataDir), ["config.yaml"]);
      assert.equal((yield* fs.stat(`${dataDir}/config.yaml`)).mode & 0o077, 0);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("ensureMiniMaxDataContributionOff for several chats", () => {
  it.effect("lets subagents that start together share a new folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataDir = `${yield* fs.makeTempDirectoryScoped()}/minimax`;
      for (let round = 0; round < 5; round++) {
        yield* fs.remove(dataDir, { recursive: true, force: true });
        yield* Effect.forEach(
          Array.from({ length: 8 }),
          () => ensureMiniMaxDataContributionOff(dataDir),
          { concurrency: "unbounded" },
        );
        assert.deepEqual(yield* fs.readDirectory(dataDir), ["config.yaml"]);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("miniMaxKeySignIn", () => {
  const key = { MCODE_PROVIDER_API_KEY: "sk-cp-fixture" };
  it("signs in at launch only for MiniMax Code with a key method and a key", () => {
    assert.deepEqual(
      miniMaxKeySignIn(
        { agentId: "minimax-code", authMethodId: "minimax-code-api-key-global" },
        key,
      ),
      { authenticateEagerly: true },
    );
    for (const [settings, environment] of [
      [{ agentId: "minimax-code", authMethodId: "minimax-code-login-global" }, key],
      [{ agentId: "minimax-code", authMethodId: "" }, key],
      [{ agentId: "minimax-code", authMethodId: "minimax-code-api-key-global" }, {}],
      [{ agentId: "minimax-code", authMethodId: "minimax-code-api-key-global" }, undefined],
      [{ agentId: "qwen-code", authMethodId: "minimax-code-api-key-global" }, key],
    ] as const)
      assert.deepEqual(miniMaxKeySignIn(settings, environment), {});
  });
});

describe("steerMiniMaxTurn", () => {
  const steer = (
    answer: Effect.Effect<unknown, EffectAcpErrors.AcpRequestError>,
    turnOver = false,
  ) => {
    const sent: Array<{ method: string; payload: unknown }> = [];
    return steerMiniMaxTurn({
      driver: ProviderDriverKind.make("acpRegistry"),
      runtime: {
        request: (method: string, payload: unknown) =>
          Effect.sync(() => sent.push({ method, payload })).pipe(Effect.andThen(answer)),
      } as never,
      sessionId: "session",
      text: "use tabs",
      messageId: MessageId.make("message"),
      providerTurnId: ProviderTurnId.make("turn"),
      providerThreadId: ProviderThreadId.make("thread"),
      toolRunning: false,
      turnOver: { await: Effect.void, isDone: Effect.succeed(turnOver) },
    }).pipe(
      Effect.match({
        onSuccess: () => ({ outcome: "steered" as const, sent }),
        onFailure: (error) => ({ outcome: error._tag, sent }),
      }),
    );
  };

  it.effect("hands the text to the running turn", () =>
    Effect.gen(function* () {
      const { outcome, sent } = yield* steer(Effect.succeed({ turnId: "t", mode: "steered" }));
      assert.equal(outcome, "steered");
      assert.deepEqual(sent, [
        {
          method: "mcode/session/steer",
          payload: { sessionId: "session", text: "use tabs", clientRequestId: "message" },
        },
      ]);
    }),
  );

  it.effect("gives the message back when mcode has no running turn or the turn is over", () =>
    Effect.gen(function* () {
      const refused = yield* steer(
        Effect.fail(EffectAcpErrors.AcpRequestError.invalidParams("no active turn")),
      );
      assert.equal(refused.outcome, "ProviderAdapterSteerRunUnsupportedError");
      const activated = yield* steer(Effect.succeed({ mode: "activated" }));
      assert.equal(activated.outcome, "ProviderAdapterSteerRunUnsupportedError");
      const over = yield* steer(Effect.succeed({ mode: "steered" }), true);
      assert.equal(over.outcome, "ProviderAdapterSteerRunUnsupportedError");
      assert.deepEqual(over.sent, []);
    }),
  );
});

describe("miniMaxModelNotice", () => {
  const chunk = (text: string) =>
    ({
      sessionId: "session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    }) as const;

  it("drops the line when the key's route served the model that was asked for", () => {
    const same = miniMaxModelNotice(
      chunk(
        "Model replacement: requested minimax/MiniMax-M4, served by minimax_api/MiniMax-M4 (runtime_selection: runtime_selected_different_effective_model).",
      ),
    );
    assert.deepEqual(same.update, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
    });
  });

  it("turns a different model into a notice and leaves replies alone", () => {
    const other = miniMaxModelNotice(
      chunk(
        "Model replacement: requested minimax/MiniMax-M4, served by minimax_api/MiniMax-M3.1-Flash (runtime_selection: fallback).",
      ),
    );
    assert.deepEqual(other.update, {
      sessionUpdate: "notice",
      severity: "warning",
      title: "MiniMax answered with MiniMax-M3.1-Flash, not the MiniMax-M4 this chat asked for.",
    });
    const reply = chunk("Model replacement: requested by the user, done.");
    assert.strictEqual(miniMaxModelNotice(reply), reply);
  });
});
