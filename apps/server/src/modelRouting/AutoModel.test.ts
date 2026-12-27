import { expect, it } from "@effect/vitest";
import {
  type ChatAttachment,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpSubagentTarget,
  type OrchestratorMcpTarget,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoModel from "./AutoModel.ts";
import * as ModelRoutingHook from "./ModelRoutingHook.ts";

const projectId = ProjectId.make("project:auto");

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<string>,
  over: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-22T00:00:00.000Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
  ...over,
});

const OPUS = "claude-opus-5-6";
const ASTRA = "gpt-6.3-astra";
const NEON = "gemini-4-neon";

const claude = (over: Partial<ServerProvider> = {}) =>
  provider("claudeAgent", "claudeAgent", [OPUS], { continuation: { groupKey: "claude" }, ...over });
const codex = (over: Partial<ServerProvider> = {}) => provider("codex", "codex", [ASTRA], over);
const antigravity = (over: Partial<ServerProvider> = {}) =>
  provider("antigravity", "antigravity", [NEON], {
    showInteractionModeToggle: false,
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    ...over,
  });

const fallback: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: ASTRA,
  options: [{ id: "reasoningEffort", value: "high" }],
};

/** Every model it was offered, best first by `order`, as `instance/model`. */
const rankingHook = (
  order: ReadonlyArray<string>,
  answer: Partial<ModelRoutingHook.ModelRoutingSuggestion> = {},
) => {
  const asked: ModelRoutingHook.ModelRoutingSuggestInput[] = [];
  const hook: ModelRoutingHook.ModelRoutingHookShape = {
    enabled: true,
    suggest: (input) =>
      Effect.sync(() => {
        asked.push(input);
        const routes = input.providers
          .flatMap((entry) => entry.models.map(({ slug }) => [entry.instanceId, slug] as const))
          .toSorted((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]))
          .slice(0, 2)
          .map(([instanceId, model]) => ({ instanceId, model }));
        return routes.length === 0
          ? null
          : { routerPick: "", routes, domain: "coding", latencyMs: 1, ...answer };
      }),
    shadowAutoDecision: () => Effect.void,
  };
  return { asked, hook };
};

interface Setup {
  readonly currentProviders?: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly hook: ModelRoutingHook.ModelRoutingHookShape;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly resolveEffort?: ProviderRegistry.ProviderRegistry["Service"]["resolveTurnModelSelection"];
}

const layerFor = ({ providers, hook, settings, resolveEffort, currentProviders }: Setup) =>
  AutoModel.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ModelRoutingHook.ModelRoutingHook, hook),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: currentProviders ?? Effect.succeed(providers),
          resolveTurnModelSelection: resolveEffort ?? Effect.succeed,
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed(providers.map(({ instanceId }) => instanceId)),
        }),
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
          ),
          ...settings,
        }),
      ),
    ),
  );

const image: ChatAttachment = {
  type: "image",
  id: "image-1" as never,
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 10,
};
const file: ChatAttachment = { ...image, type: "file", name: "notes.pdf" } as never;

type PickInput = Parameters<AutoModel.AutoModel["Service"]["pickForNewChat"]>[0];

const pick = (setup: Setup, input: Partial<PickInput> = {}) =>
  Effect.gen(function* () {
    const auto = yield* AutoModel.AutoModel;
    return yield* auto.pickForNewChat({
      projectId,
      text: "Fix the flaky sync test",
      attachments: [],
      fallback,
      runtimeMode: "full-access",
      interactionMode: "default",
      ...input,
    });
  }).pipe(Effect.provide(layerFor(setup)));

const onFallback = {
  modelSelection: fallback,
  runtimeMode: "full-access",
  interactionMode: "default",
  autoModel: { picked: false, modelSelection: fallback },
};

const limited: Partial<ServerProvider> = {
  recentFailure: {
    kind: "usage_limit",
    message: "Usage limit reached.",
    occurredAt: "1970-01-01T00:00:00.000Z",
    resetAt: "2999-01-01T00:00:00.000Z",
  },
};

describe("Auto for a new chat", () => {
  it.effect("starts on the router's pick, at the level the person uses on that model", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const usual = [{ id: "effort", value: "max" }];
      const result = yield* pick({
        providers: [codex(), claude()],
        hook,
        resolveEffort: (selection) => Effect.succeed({ ...selection, options: usual }),
      });
      const chosen = { instanceId: "claudeAgent", model: OPUS };
      // The chat's own level stays open, so its turn takes the usual one as any new chat's does.
      expect(result.modelSelection).toEqual(chosen);
      expect(result.autoModel).toEqual({
        picked: true,
        modelSelection: { ...chosen, options: usual },
      });
      expect(asked[0]).toMatchObject({
        prompt: "Fix the flaky sync test",
        sessionKind: "main_chat",
      });
      expect(asked[0]).not.toHaveProperty("attachmentCount");
    }),
  );

  it.effect("judges a question after a linked chat without that chat's title", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const linked = "[Build a black hole simulation](t3-context://v1/thread/thread_1)";
      const says = (text: string) => pick({ providers: [codex(), claude()], hook }, { text });
      yield* says(`${linked} how's it doing`);
      yield* says(`${linked} make the lighting better`);
      yield* says(`${linked} is it broken? fix it`);
      expect(asked.map(({ prompt }) => prompt)).toEqual([
        "how's it doing",
        "Build a black hole simulation make the lighting better",
        "Build a black hole simulation is it broken? fix it",
      ]);
      expect(asked[0]?.attached).toEqual(["thread"]);
    }),
  );

  it.effect("tells the router what came with the message", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const setup = { providers: [codex(), claude()], hook };
      yield* pick(setup, {
        text: "why does [npm test](t3-context://v1/terminal/terminal_1) fail",
        attachments: [image, file, image],
      });
      yield* pick(setup);
      expect(asked[0]?.attached).toEqual(["image", "file", "terminal"]);
      expect(asked[1]).not.toHaveProperty("attached");
    }),
  );

  it.effect("starts on a model that hears attached audio, while one can", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA, NEON]);
      const clip = { ...image, type: "file", name: "take.mp3", mimeType: "audio/mpeg" } as never;
      const start = (providers: ReadonlyArray<ServerProvider>) =>
        pick({ providers, hook }, { text: "Is this voice too flat?", attachments: [clip] }).pipe(
          Effect.map(({ modelSelection }) => modelSelection.model),
        );
      expect(yield* start([claude(), codex(), antigravity()])).toBe(NEON);
      const listens = codex({
        models: codex().models.map((model) => ({ ...model, capabilities: { audioInput: true } })),
      });
      expect(yield* start([claude(), listens, antigravity()])).toBe(ASTRA);
      expect(yield* start([claude(), codex(), antigravity(limited)])).toBe(OPUS);
    }),
  );

  it.effect("asks for fresh limits, and keeps a plan an hours-old reading calls used up", () =>
    Effect.gen(function* () {
      const checkedAt = "2026-12-22T15:30:00.000Z";
      const google = antigravity({
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini · Weekly",
              kind: "weekly",
              usedPercent: 100,
              limited: true,
              resetsAt: "2026-12-28T00:00:00.000Z",
            },
          ],
        },
      });
      const refreshes = yield* Ref.make(0);
      const { asked, hook } = rankingHook([NEON]);
      const start = pick({
        providers: [google],
        hook: { ...hook, refreshLimits: Ref.update(refreshes, (count) => count + 1) },
      }).pipe(Effect.map(({ modelSelection }) => modelSelection.model));

      yield* TestClock.setTime(Date.parse(checkedAt) + 30 * 60_000);
      expect(yield* start).toBe(fallback.model);
      expect(asked).toEqual([]);
      expect(yield* Ref.get(refreshes)).toBe(1);

      yield* TestClock.setTime(Date.parse(checkedAt) + 3 * 60 * 60_000);
      expect(yield* start).toBe(NEON);
      // To the router it is nearly used up, so any plan with room comes first.
      expect(asked[0]?.providers[0]?.usageLimits?.windows[0]).toMatchObject({
        usedPercent: 99,
        limited: false,
      });
      expect(yield* Ref.get(refreshes)).toBe(2);
    }),
  );

  it.effect("records the level the picker shows for a provider left on its own default", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const effort = {
        id: "reasoning",
        label: "Reasoning",
        type: "select",
        currentValue: "medium",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
        ],
      } as const;
      const chosen = { instanceId: "claudeAgent", model: OPUS };
      const result = yield* pick({
        providers: [
          codex(),
          claude({
            models: claude().models.map((model) => ({
              ...model,
              capabilities: { optionDescriptors: [effort] },
            })),
          }),
        ],
        hook,
      });
      expect(result.modelSelection).toEqual(chosen);
      expect(result.autoModel.modelSelection).toEqual({
        ...chosen,
        options: [{ id: "reasoning", value: "medium" }],
      });
    }),
  );

  it.effect("says it picked when its pick is also the model the chat would have used", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([ASTRA, OPUS]);
      const result = yield* pick({ providers: [codex(), claude()], hook });
      expect(result.autoModel.picked).toBe(true);
      expect(result.modelSelection).toEqual({ instanceId: "codex", model: ASTRA });
    }),
  );

  it.effect.each([
    ["a signed-out provider", claude({ auth: { status: "unauthenticated" } }), {}],
    ["a provider that is not installed", claude({ installed: false }), {}],
    ["a provider that is off", claude({ enabled: false }), {}],
    ["a plan at its limit", claude(limited), {}],
    [
      "a hidden model",
      claude(),
      { providerModelPreferences: { claudeAgent: { hiddenModels: [OPUS], modelOrder: [] } } },
    ],
    [
      "a model that is gone",
      claude({
        models: claude().models.map((model) => ({ ...model, unavailableReason: "retired" })),
      }),
      {},
    ],
  ] as const)("never offers the router %s", ([, blocked, settings]) =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const result = yield* pick({
        providers: [codex(), blocked],
        hook,
        settings: settings as Setup["settings"],
      });
      expect(asked[0]!.providers.map(({ instanceId }) => instanceId)).toEqual(["codex"]);
      expect(result.modelSelection.instanceId).toBe("codex");
    }),
  );

  it.effect("ignores a route that is not in the live catalog, and takes the backup", () =>
    Effect.gen(function* () {
      const hook: ModelRoutingHook.ModelRoutingHookShape = {
        ...rankingHook([]).hook,
        suggest: () =>
          Effect.succeed({
            routerPick: "",
            routes: [
              { instanceId: "claudeAgent", model: "claude-opus-9" },
              { instanceId: "claudeAgent", model: OPUS },
            ],
            domain: "coding",
            latencyMs: 1,
          }),
      };
      const result = yield* pick({ providers: [codex(), claude()], hook });
      expect(result.modelSelection.model).toBe(OPUS);
      // With nothing it named in the catalog, the chat starts as sent.
      expect(yield* pick({ providers: [codex()], hook })).toEqual(onFallback);
    }),
  );

  it.effect("uses the backup if the plan runs out while Auto picks a new chat", () =>
    Effect.gen(function* () {
      const providers = [codex(), claude()];
      const current = yield* Ref.make(providers);
      const { hook } = rankingHook([OPUS, ASTRA]);
      const result = yield* pick({
        providers,
        currentProviders: Ref.get(current),
        hook: {
          ...hook,
          suggest: (request) =>
            hook
              .suggest(request)
              .pipe(Effect.tap(() => Ref.set(current, [codex(), claude(limited)]))),
        },
      });
      expect(result.modelSelection.model).toBe(ASTRA);
      expect(result.autoModel).toMatchObject({
        picked: true,
        modelSelection: result.modelSelection,
      });
    }),
  );

  it.effect("skips a model whose level has to be chosen by hand", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const result = yield* pick({
        providers: [codex(), claude()],
        hook,
        resolveEffort: (selection) => Effect.succeed(selection.model === OPUS ? null : selection),
      });
      expect(result.modelSelection.model).toBe(ASTRA);
    }),
  );

  it.effect("with an image, leaves out models that can't see; another file changes nothing", () =>
    Effect.gen(function* () {
      const blind = claude({
        models: claude().models.map((model) => ({ ...model, capabilities: { imageInput: false } })),
      });
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const setup = { providers: [codex(), blind], hook };
      expect((yield* pick(setup, { attachments: [image, file] })).modelSelection.model).toBe(ASTRA);
      expect(asked[0]!.attachmentCount).toBe(1);
      expect((yield* pick(setup, { attachments: [file] })).modelSelection.model).toBe(OPUS);
      expect(asked[1]).not.toHaveProperty("attachmentCount");
    }),
  );

  it.effect.each([
    ["nothing", ""],
    ["blank text", "  \n "],
    ["the stand-in text for attachments", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT],
    ["an image chip alone", "![shot.png](t3-context://v1/image/ctx_1)"],
  ] as const)("starts as sent without asking when the message says %s", ([, text]) =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS]);
      const result = yield* pick(
        { providers: [codex(), claude()], hook },
        { text, attachments: [image] },
      );
      expect(result).toEqual(onFallback);
      expect(asked).toEqual([]);
    }),
  );

  it.effect("starts as sent once the router takes longer than its deadline", () =>
    Effect.gen(function* () {
      const hook = { ...rankingHook([]).hook, suggest: () => Effect.never };
      const fiber = yield* pick({ providers: [codex(), claude()], hook }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("1500 millis");
      expect(yield* Fiber.join(fiber)).toEqual(onFallback);
    }),
  );

  it.effect("starts as sent when the router breaks, has no answer or is not installed", () =>
    Effect.gen(function* () {
      const providers = [codex(), claude()];
      const { hook } = rankingHook([OPUS]);
      for (const suggest of [() => Effect.die("broken"), () => Effect.succeed(null)])
        expect(yield* pick({ providers, hook: { ...hook, suggest } })).toEqual(onFallback);
      expect(yield* pick({ providers, hook: { ...hook, enabled: false } })).toEqual(onFallback);
    }),
  );

  it.effect("only picks from the providers a computer has", () =>
    Effect.gen(function* () {
      for (const text of ["Fix it", "Design a page", "Research prices", "Review this"]) {
        const { hook } = rankingHook(["grok-4-7", "qwen4-35b", NEON, OPUS, ASTRA]);
        const result = yield* pick(
          { providers: [codex(), claude(), antigravity()], hook },
          { text },
        );
        expect(result.modelSelection).toEqual({ instanceId: "antigravity", model: NEON });
      }
    }),
  );

  it.effect("takes the account the router balanced, or the last used one with balancing off", () =>
    Effect.gen(function* () {
      const second = provider("claude_2", "claudeAgent", [OPUS], {
        continuation: { groupKey: "claude" },
      });
      const hook: ModelRoutingHook.ModelRoutingHookShape = {
        ...rankingHook([]).hook,
        suggest: () =>
          Effect.succeed({
            routerPick: "",
            routes: [{ instanceId: "claude_2", model: OPUS }],
            domain: "coding",
            latencyMs: 1,
          }),
      };
      const onFirst = { fallback: { instanceId: claude().instanceId, model: OPUS } };
      const accountOf = (settings: Setup["settings"], first = claude()) =>
        pick({ providers: [codex(), first, second], hook, settings }, onFirst).pipe(
          Effect.map(({ modelSelection }) => modelSelection.instanceId),
        );
      expect(yield* accountOf({ balanceAccounts: true })).toBe("claude_2");
      expect(yield* accountOf({ balanceAccounts: false })).toBe("claudeAgent");
      // An account that can't take the chat is no reason to refuse the pick.
      expect(yield* accountOf({ balanceAccounts: false }, claude(limited))).toBe("claude_2");
    }),
  );

  it.effect("keeping the previous account cannot silently drop the chosen mode", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS]);
      const previous = claude({ showInteractionModeToggle: false });
      const second = claude({ instanceId: ProviderInstanceId.make("claude_2") });
      const result = yield* pick(
        { providers: [previous, second], hook, settings: { balanceAccounts: false } },
        { fallback: { instanceId: previous.instanceId, model: OPUS }, interactionMode: "plan" },
      );
      expect(result.modelSelection.instanceId).toBe(second.instanceId);
      expect(result.interactionMode).toBe("plan");
    }),
  );

  it.effect("only picks a model that runs in the chosen modes", () =>
    Effect.gen(function* () {
      const providers = [codex(), claude(), antigravity()];
      const chosen = [
        { runtimeMode: "full-access", interactionMode: "plan" },
        { runtimeMode: "auto", interactionMode: "default" },
      ] as const;
      for (const modes of chosen) {
        const { hook } = rankingHook([NEON, OPUS, ASTRA]);
        const result = yield* pick({ providers, hook }, modes);
        expect(result).toMatchObject({ ...modes, modelSelection: { model: OPUS } });
      }
    }),
  );

  it.effect("changes a mode as switching by hand does when no model runs in it", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([NEON]);
      const result = yield* pick(
        { providers: [codex(limited), claude(limited), antigravity()], hook },
        { runtimeMode: "auto", interactionMode: "plan" },
      );
      expect(result).toMatchObject({
        modelSelection: { model: NEON },
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
    }),
  );

  it.effect("keeps why it was picked, and only the runner-ups that could start now", () =>
    Effect.gen(function* () {
      const why = {
        work: "design work",
        because: "preference",
        light: false,
        runnerUps: [
          { instanceId: antigravity().instanceId, model: NEON },
          { instanceId: codex().instanceId, model: ASTRA },
          { instanceId: codex().instanceId, model: "gpt-gone" },
        ],
      };
      const { hook } = rankingHook([OPUS, ASTRA], { why });
      const { autoModel } = yield* pick({
        providers: [codex(), claude(), antigravity(limited)],
        hook,
      });
      expect(autoModel).toEqual({
        picked: true,
        modelSelection: { instanceId: "claudeAgent", model: OPUS },
        ...why,
        runnerUps: [{ instanceId: "codex", model: ASTRA }],
      });
    }),
  );

  it.effect("gives no reason for a backup that the router did not put first", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA], {
        why: {
          work: "design work",
          because: "preference",
          light: false,
          runnerUps: [{ instanceId: codex().instanceId, model: ASTRA }],
        },
      });
      const { autoModel } = yield* pick({
        providers: [codex(), claude()],
        hook,
        resolveEffort: (selection) => Effect.succeed(selection.model === OPUS ? null : selection),
      });
      expect(autoModel).toEqual({
        picked: true,
        modelSelection: { instanceId: "codex", model: ASTRA },
        work: "design work",
        runnerUps: [],
      });
    }),
  );

  it.effect("is offered only while the router can answer", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([]);
      const available = (over: Partial<ModelRoutingHook.ModelRoutingHookShape>) =>
        Effect.gen(function* () {
          return yield* (yield* AutoModel.AutoModel).available;
        }).pipe(Effect.provide(layerFor({ providers: [], hook: { ...hook, ...over } })));
      expect(yield* available({})).toBe(true);
      expect(yield* available({ enabled: false })).toBe(false);
      expect(yield* available({ available: Effect.succeed(false) })).toBe(false);
    }),
  );
});

describe("a chat outgrowing its light model", () => {
  const LIGHT = "claude-sonnet-5-6";
  const onLight = { instanceId: ProviderInstanceId.make("claudeAgent"), model: LIGHT };
  const strong = { why: { work: "design work", light: false }, domain: "ui_design" };
  const request = "Build a landing page for my bakery";
  const stronger = (
    answer: Partial<ModelRoutingHook.ModelRoutingSuggestion>,
    input: Partial<
      Parameters<AutoModel.AutoModel["Service"]["strongerForFollowUp"]>[0] & {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly order: ReadonlyArray<string>;
      }
    > = {},
  ) => {
    const { order = [OPUS, LIGHT], providers, ...followUp } = input;
    const { asked, hook } = rankingHook(order, answer);
    return Effect.gen(function* () {
      const auto = yield* AutoModel.AutoModel;
      const route = yield* auto.strongerForFollowUp({
        projectId,
        text: request,
        attachments: [],
        current: onLight,
        runtimeMode: "full-access",
        interactionMode: "default",
        ...followUp,
      });
      return { route, asked };
    }).pipe(
      Effect.provide(
        layerFor({
          providers: providers ?? [provider("claudeAgent", "claudeAgent", [LIGHT, OPUS])],
          hook,
        }),
      ),
    );
  };

  it.effect("names the stronger model the router picks for clear, real work", () =>
    Effect.gen(function* () {
      const { asked, route } = yield* stronger(strong);
      expect(route).toEqual({ instanceId: "claudeAgent", model: OPUS });
      expect(asked[0]).toMatchObject({ prompt: request, sessionKind: "main_chat" });
    }),
  );

  it.effect.each([
    ["thanks", "Thanks, that works"],
    ["a short yes", "Yes do that"],
    ["a question about hard work", "How do I build a landing page for my bakery?"],
    ["an image alone", "![shot.png](t3-context://v1/image/ctx_1)"],
  ] as const)("never asks the router about %s", ([, text]) =>
    Effect.gen(function* () {
      const { asked, route } = yield* stronger(strong, { text });
      expect(route).toBeNull();
      expect(asked).toEqual([]);
    }),
  );

  it.effect("says nothing unless the router is sure of the work and of a stronger model", () =>
    Effect.gen(function* () {
      const quiet = [
        stronger({ ...strong, domain: "general" }),
        stronger({ ...strong, why: { work: "quick questions", light: true } }),
        // An answer without reasons says nothing about how strong the pick is.
        stronger({ domain: "ui_design" }),
        stronger(strong, { order: [LIGHT, OPUS] }),
        // The only stronger model is out, or would need other modes than the chat's.
        stronger(strong, { providers: [provider("claudeAgent", "claudeAgent", [LIGHT])] }),
        stronger(strong, {
          order: [NEON],
          providers: [antigravity()],
          interactionMode: "plan",
        }),
      ];
      for (const answer of quiet) expect((yield* answer).route).toBeNull();
    }),
  );

  it.effect("gives up quietly when the router breaks", () =>
    Effect.gen(function* () {
      const hook = { ...rankingHook([]).hook, suggest: () => Effect.die("broken") };
      const route = yield* Effect.gen(function* () {
        const auto = yield* AutoModel.AutoModel;
        return yield* auto.strongerForFollowUp({
          projectId,
          text: request,
          attachments: [],
          current: onLight,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      }).pipe(Effect.provide(layerFor({ providers: [claude()], hook })));
      expect(route).toBeNull();
    }),
  );
});

describe('a subagent on model "auto"', () => {
  const resolveWith = (
    hook: ModelRoutingHook.ModelRoutingHookShape | undefined,
    target: OrchestratorMcpSubagentTarget | undefined,
    over: {
      readonly providers?: ReadonlyArray<ServerProvider>;
      readonly refuses?: ReadonlyArray<string>;
      readonly imageCount?: number;
      readonly hearing?: "clips" | "files";
      readonly task?: string;
      readonly role?: "implementation" | "design" | "test" | "general" | "review";
      readonly parentModel?: string;
      readonly without?: ReadonlySet<string>;
      readonly lead?: string;
      readonly balanceAccounts?: boolean;
    } = {},
  ) => {
    const tried: Array<OrchestratorMcpTarget | undefined> = [];
    return AutoModel.resolveSubagentTarget(
      hook,
      {
        target,
        task: over.task ?? "Build the settings page",
        role: over.role,
        parentModel: over.parentModel,
        without: over.without,
        imageCount: over.imageCount ?? 0,
        hearing: over.hearing,
        inheritedInstanceId: ProviderInstanceId.make(over.lead ?? "codex"),
        providers: over.providers ?? [codex(), claude()],
        settings: {
          balanceAccounts: over.balanceAccounts ?? true,
          providerInstances: Object.fromEntries(
            (over.providers ?? []).map(({ instanceId, driver }) => [
              instanceId,
              { driver, enabled: true },
            ]),
          ),
          projectSettingsOverrides: {},
          providerModelPreferences: null,
        },
        projectId: null,
      },
      (requested) => {
        tried.push(requested);
        return over.refuses?.includes(requested?.model ?? "")
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "provider_unavailable",
                message: `${requested?.model} is out.`,
              }),
            )
          : Effect.succeed(requested);
      },
    ).pipe(
      Effect.map((resolved) => ({ resolved, tried })),
      Effect.mapError((error) => ({ message: error.message, tried })),
    );
  };

  it.effect("names the router's pick as if the lead had, for the brief and its role", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const { tried } = yield* resolveWith(hook, { model: "auto" }, { role: "design" });
      expect(tried).toEqual([{ providerInstanceId: "claudeAgent", model: OPUS }]);
      expect(asked[0]).toMatchObject({
        prompt: "Build the settings page",
        sessionKind: "subagent",
        taskKind: "ui",
      });
      yield* resolveWith(hook, { model: "auto" }, { role: "test" });
      yield* resolveWith(hook, { model: "auto" }, { role: "general" });
      expect(asked.slice(1).map(({ taskKind }) => taskKind)).toEqual(["code", undefined]);
    }),
  );

  it.effect("stays on the lead's account with balancing off, while that can take it", () =>
    Effect.gen(function* () {
      const second = provider("claude_2", "claudeAgent", [OPUS], {
        continuation: { groupKey: "claude" },
      });
      const hook: ModelRoutingHook.ModelRoutingHookShape = {
        ...rankingHook([]).hook,
        suggest: () =>
          Effect.succeed({
            routerPick: "",
            routes: [{ instanceId: "claude_2", model: OPUS }],
            domain: "coding",
            latencyMs: 1,
          }),
      };
      const accountOf = (lead: string, balanceAccounts: boolean, first = claude()) =>
        resolveWith(
          hook,
          { model: "auto" },
          { providers: [codex(), first, second], lead, balanceAccounts },
        ).pipe(Effect.map(({ resolved }) => resolved?.providerInstanceId));
      expect(yield* accountOf("claudeAgent", true)).toBe("claude_2");
      expect(yield* accountOf("claudeAgent", false)).toBe("claudeAgent");
      expect(yield* accountOf("claudeAgent", false, claude(limited))).toBe("claude_2");
      // A lead on another harness has no account of this one to stay on.
      expect(yield* accountOf("codex", false)).toBe("claude_2");
    }),
  );

  it.effect("hands over the reasons to keep, and drops the one a backup does not have", () =>
    Effect.gen(function* () {
      const why = {
        work: "coding",
        because: "results",
        light: false,
        runnerUps: [
          { instanceId: ProviderInstanceId.make("codex"), model: ASTRA },
          { instanceId: ProviderInstanceId.make("antigravity"), model: NEON },
        ],
      };
      const { hook } = rankingHook([OPUS, ASTRA], { why });
      const reasonsFor = (target: OrchestratorMcpTarget, refused?: string) =>
        AutoModel.resolveSubagentTarget(
          hook,
          {
            target,
            task: "Build the settings page",
            imageCount: 0,
            inheritedInstanceId: undefined,
            providers: [codex(), claude()],
            settings: {
              providerInstances: {},
              projectSettingsOverrides: {},
              providerModelPreferences: null,
            },
            projectId: null,
          },
          (requested, reasons) =>
            requested?.model === refused
              ? Effect.fail(
                  new OrchestratorMcpFailure({ code: "model_unavailable", message: "Out." }),
                )
              : Effect.succeed(reasons),
        );
      expect(yield* reasonsFor({ model: "auto" })).toEqual({ ...why, domain: "coding" });
      expect(yield* reasonsFor({ model: "auto" }, OPUS)).toEqual({
        work: "coding",
        domain: "coding",
        runnerUps: [{ instanceId: "antigravity", model: NEON }],
      });
      expect(yield* reasonsFor({ model: ASTRA })).toBeUndefined();
    }),
  );

  it.effect("keeping the lead's account cannot lose the only sound generator", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS]);
      const second = claude({
        instanceId: ProviderInstanceId.make("claude_2"),
        skills: [{ name: "audiogen:generate-audio", path: "/skills/sound", enabled: true }],
      });
      const { resolved } = yield* resolveWith(
        hook,
        { model: "auto" },
        {
          providers: [claude(), second],
          lead: "claudeAgent",
          task: "Generate the sound of rain.",
          balanceAccounts: false,
        },
      );
      expect(resolved?.providerInstanceId).toBe(second.instanceId);
    }),
  );

  it.effect("only offers models that hear to a job that takes listening", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA, NEON]);
      const listens = codex({
        models: codex().models.map((model) => ({ ...model, capabilities: { audioInput: true } })),
      });
      const providers = [claude(), listens, antigravity()];
      const picked = (hearing: "clips" | "files") =>
        resolveWith(hook, { model: "auto" }, { providers, hearing }).pipe(
          Effect.map(({ resolved }) => resolved?.model),
        );
      expect(yield* picked("clips")).toBe(ASTRA);
      // Codex takes attached clips only, so a video or a file the brief names is Gemini's.
      expect(yield* picked("files")).toBe(NEON);
      const refused = yield* resolveWith(
        hook,
        { model: "auto" },
        { providers: [claude()], hearing: "clips" },
      ).pipe(Effect.flip);
      expect(refused.message).toContain("hear audio");
    }),
  );

  it.effect("leaves models that are spoken for out of the choice", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const { resolved } = yield* resolveWith(
        hook,
        { model: "auto" },
        { without: new Set([OPUS]) },
      );
      expect(resolved?.model).toBe(ASTRA);
    }),
  );

  it.effect("picks only among the models it is given, by the names people use for them", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA, NEON]);
      const providers = [claude(), codex(), antigravity()];
      const among = (...models: string[]) =>
        resolveWith(hook, { models }, { providers }).pipe(
          Effect.map(({ resolved }) => resolved?.model),
        );
      expect(yield* among("astra 6.3", "Gemini 4 Neon")).toBe(ASTRA);
      expect(yield* among(NEON)).toBe(NEON);
      expect(yield* among("gemini 4 neon", "opus 5.6")).toBe(OPUS);
      // The first choice is out: the next of the list, never one outside it.
      const { tried } = yield* resolveWith(
        hook,
        { models: ["Astra 6.3", "Neon"] },
        { providers, refuses: [ASTRA] },
      );
      expect(tried.map((target) => target?.model)).toEqual([ASTRA, NEON]);
      expect(tried[0]).not.toHaveProperty("models");
    }),
  );

  it.effect("finds the account of a model named without one, when the lead's own lacks it", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const named = (target: OrchestratorMcpSubagentTarget, over = {}) =>
        resolveWith(hook, target, { lead: "claudeAgent", ...over }).pipe(
          Effect.map(({ resolved }) => resolved),
        );
      const options = [{ id: "reasoningEffort", value: "high" }];
      expect(yield* named({ model: ASTRA, options })).toEqual({
        model: ASTRA,
        options,
        providerInstanceId: "codex",
      });
      // The lead's own account has it, or none can run it now: left as it was asked.
      expect(yield* named({ model: OPUS })).toEqual({ model: OPUS });
      expect(yield* named({ model: ASTRA }, { providers: [claude()] })).toEqual({ model: ASTRA });
    }),
  );

  it.effect("a shared alias on another account cannot slip another model into the list", () =>
    Effect.gen(function* () {
      const on = (instanceId: string, aliasFor: string) => {
        const account = provider(instanceId, "claudeAgent", ["fast"]);
        return {
          ...account,
          models: account.models.map((m) => ({ ...m, name: aliasFor, aliasFor })),
        };
      };
      const providers = [on("first", "claude-sonnet-5-6"), on("second", OPUS)];
      const { hook } = rankingHook(["fast"]);
      const { resolved, tried } = yield* resolveWith(hook, { models: ["Opus 5.6"] }, { providers });
      expect(resolved?.providerInstanceId).toBe("second");
      expect(tried).toHaveLength(1);
    }),
  );

  it.effect("says which listed name it does not know, and when none can start", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, ASTRA]);
      const message = (target: OrchestratorMcpSubagentTarget, providers = [claude(), codex()]) =>
        resolveWith(hook, target, { providers }).pipe(
          Effect.flip,
          Effect.map((refusal) => refusal.message),
        );
      expect(yield* message({ models: ["opus 5.6", "opus 7"] })).toContain('goes by "opus 7".');
      expect(yield* message({ models: ["opus 5.6"] }, [claude(limited), codex()])).toContain(
        "none of these models",
      );
      expect(yield* message({ model: OPUS, models: ["astra"] })).toContain("Pass it alone");
      expect(asked).toEqual([]);
    }),
  );

  it.effect("refuses a model the user's rules keep from agents, unless the user named it", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const ruled = { ...hook, rulesOut: (model: string) => model === ASTRA };
      const refused = yield* resolveWith(ruled, { model: ASTRA }).pipe(Effect.flip);
      expect(refused.message).toContain(`rule out ${ASTRA}`);
      // Asked before any computer's own catalog, so it holds for the other computer too.
      expect(refused.tried).toEqual([]);
      const named = { model: ASTRA, userNamedModel: true };
      expect((yield* resolveWith(ruled, named)).resolved).toEqual(named);
      // The lead runs on Codex, so Opus comes with the account that has it.
      expect((yield* resolveWith(ruled, { model: OPUS })).tried).toEqual([
        { model: OPUS, providerInstanceId: "claudeAgent" },
      ]);
      expect((yield* resolveWith(hook, { model: ASTRA })).tried).toEqual([{ model: ASTRA }]);
      // A rule can also be about one account.
      const small = ProviderInstanceId.make("small");
      const offPlan = {
        ...hook,
        rulesOut: (model: string, instanceId?: string) => model === ASTRA && instanceId === small,
      };
      const there = { model: ASTRA, providerInstanceId: small };
      expect((yield* resolveWith(offPlan, there).pipe(Effect.flip)).message).toContain(
        `rule out ${ASTRA} on small`,
      );
      expect((yield* resolveWith(offPlan, { model: ASTRA })).tried).toEqual([{ model: ASTRA }]);
    }),
  );

  it.effect(
    "attack: target.models cannot bypass rulesOut, empty lists cannot skip Auto, and disabled router never falls through to inherited models",
    () =>
      Effect.gen(function* () {
        const { hook } = rankingHook([ASTRA, OPUS]);
        const ruled = { ...hook, rulesOut: (model: string) => model === ASTRA };

        // 1. Listing only a ruled-out model in target.models must be refused, not routed.
        const onlyRuled = yield* resolveWith(ruled, { models: [ASTRA] }).pipe(Effect.flip);
        expect(onlyRuled.tried).toEqual([]);

        // 2. Listing a ruled-out model alongside an allowed one must never pick the ruled-out one.
        const mixed = yield* resolveWith(ruled, { models: [ASTRA, OPUS] });
        expect(mixed.resolved?.model).toBe(OPUS);

        // 3. Account-specific rulesOut excludes that account both for target.models and accountForNamedModel.
        const small = ProviderInstanceId.make("codex_small");
        const main = ProviderInstanceId.make("codex_main");
        const smallProvider = provider(small, "codex", [ASTRA]);
        const mainProvider = provider(main, "codex", [ASTRA]);
        const offSmall = {
          ...hook,
          rulesOut: (model: string, instanceId?: string) => model === ASTRA && instanceId === small,
        };
        const routedNamed = yield* resolveWith(
          offSmall,
          { model: ASTRA },
          { providers: [claude(), smallProvider, mainProvider], lead: "claudeAgent" },
        );
        expect(routedNamed.resolved?.providerInstanceId).toBe(main);
        const routedList = yield* resolveWith(
          offSmall,
          { models: [ASTRA] },
          { providers: [claude(), smallProvider, mainProvider], lead: "claudeAgent" },
        );
        expect(routedList.resolved?.providerInstanceId).toBe(main);

        // 4. Empty target.models must be refused rather than silently inheriting the lead's model.
        const empty = yield* resolveWith(hook, { models: [] }).pipe(Effect.flip);
        expect(empty.tried).toEqual([]);
        // Beside a named model an empty list says nothing.
        const filledIn = yield* resolveWith(hook, { model: OPUS, models: [] });
        expect(filledIn.resolved?.model).toBe(OPUS);
        expect(filledIn.resolved).not.toHaveProperty("models");

        // 5. With Auto disabled, target.models must be refused even if the inherited provider has an "auto" slug.
        const cursorWithAuto = provider("cursor", "cursor", ["auto", OPUS]);
        const disabled = yield* resolveWith(
          { ...hook, enabled: false },
          { models: [OPUS] },
          { providers: [cursorWithAuto], lead: "cursor" },
        ).pipe(Effect.flip);
        expect(disabled.tried).toEqual([]);
      }),
  );

  it("says why it would pick another model than the lead named", () => {
    expect(
      AutoModel.objection(OPUS, { work: "design work", because: "preference", runnerUps: [] }),
    ).toContain(`Auto would pick ${OPUS} for design work (the user prefers it). `);
    // A reason a later router gives stays out rather than reading as a bare word.
    expect(AutoModel.objection(OPUS, { because: "moon" })).toContain(`pick ${OPUS}. It knows`);
  });

  it("is what a lead asks for by naming nothing, and leaves every named choice alone", () => {
    const asked = (routerOn: boolean, target?: OrchestratorMcpSubagentTarget) =>
      AutoModel.autoUnlessNamed(routerOn, {
        task: "Fix it.",
        ...(target === undefined ? {} : { target }),
      }).target;
    expect(asked(true)).toEqual({ model: "auto" });
    expect(asked(true, {})).toEqual({ model: "auto" });
    expect(asked(false)).toBeUndefined();
    const named = { providerInstanceId: ProviderInstanceId.make("codex") };
    expect(asked(true, named)).toBe(named);
    expect(asked(true, { model: OPUS })).toEqual({ model: OPUS });
    expect(asked(true, { models: [OPUS] })).toEqual({ models: [OPUS] });
  });

  it.effect.each(["both spent", "first refused", "second refused"])(
    "still tries the third route when earlier plans can't start (%s)",
    (state) =>
      Effect.gen(function* () {
        const providers = [claude(), codex(), antigravity()];
        const { hook } = rankingHook([OPUS, ASTRA, NEON], {
          routes: providers.map(({ instanceId, models }) => ({
            instanceId,
            model: models[0]!.slug,
          })),
          why: { because: "results", work: "coding" },
        });
        const tried: string[] = [];
        const why = yield* AutoModel.resolveSubagentTarget(
          hook,
          {
            target: { model: "auto" },
            task: "Build the settings page",
            imageCount: 0,
            inheritedInstanceId: undefined,
            providers,
            currentProviders: Effect.succeed([
              state === "first refused" ? claude() : claude(limited),
              state === "second refused" ? codex() : codex(limited),
              antigravity(),
            ]),
            projectId: null,
            settings: {
              providerInstances: Object.fromEntries(
                providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
              ),
              projectSettingsOverrides: {},
              providerModelPreferences: null,
            },
          },
          (target, reasons) => {
            tried.push(target?.model ?? "unknown");
            return target?.model === NEON
              ? Effect.succeed(reasons)
              : Effect.fail(
                  new OrchestratorMcpFailure({ code: "model_unavailable", message: "Out." }),
                );
          },
        );
        expect(tried).toEqual(
          state === "both spent" ? [NEON] : [state === "first refused" ? OPUS : ASTRA, NEON],
        );
        expect(why).toEqual({ work: "coding", domain: "coding", runnerUps: [] });
      }),
  );

  it.effect("tries the backup once when the pick can't start, and reports the pick's reason", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const target = { model: "auto" };
      const { resolved } = yield* resolveWith(hook, target, { refuses: [OPUS] });
      expect(resolved?.model).toBe(ASTRA);
      const refused = yield* resolveWith(hook, target, { refuses: [OPUS, ASTRA] }).pipe(
        Effect.flip,
      );
      expect(refused.message).toBe(`${OPUS} is out.`);
      expect(refused.tried).toHaveLength(2);
    }),
  );

  it.effect("waits for a router that is still loading, but not for good", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS, ASTRA]);
      const suggestAfter = (delay: Effect.Effect<void>) => ({
        ...hook,
        suggest: (input: ModelRoutingHook.ModelRoutingSuggestInput) =>
          Effect.andThen(delay, hook.suggest(input)),
      });
      const loading = yield* resolveWith(suggestAfter(Effect.sleep("3 seconds")), {
        model: "auto",
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("3 seconds");
      expect((yield* Fiber.join(loading)).resolved?.model).toBe(OPUS);
      const stuck = yield* resolveWith(suggestAfter(Effect.never), { model: "auto" }).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(stuck)).toEqual({
        message: "Auto took too long. Try again, or name a model.",
        tried: [],
      });
    }),
  );

  it.effect("asks for a model by name without a router or a route", () =>
    Effect.gen(function* () {
      const target = { model: "auto" };
      const { hook } = rankingHook([]);
      for (const router of [undefined, { ...hook, enabled: false }]) {
        const refused = yield* resolveWith(router, target).pipe(Effect.flip);
        expect(refused).toEqual({ message: 'No model "auto" here. Name a model.', tried: [] });
      }
      for (const suggest of [() => Effect.succeed(null), () => Effect.die("broken")]) {
        const refused = yield* resolveWith({ ...hook, suggest }, target).pipe(Effect.flip);
        expect(refused).toEqual({
          message: "Auto found no model for this task. Name one.",
          tried: [],
        });
      }
    }),
  );

  it.effect("leaves every other target to the caller, untouched", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS]);
      const cursor = provider("cursor", "cursor", ["auto"]);
      for (const target of [
        undefined,
        { model: ASTRA },
        { model: ASTRA, userNamedModel: true },
        // Cursor's own model is called "auto" as well.
        { providerInstanceId: cursor.instanceId, model: "auto" },
        { driverKind: cursor.driver, model: "auto" },
      ])
        expect((yield* resolveWith(hook, target)).tried).toEqual([target]);
      expect(asked).toEqual([]);
      const inherited = { ...cursor, instanceId: ProviderInstanceId.make("codex") };
      expect(
        (yield* resolveWith(undefined, { model: "auto" }, { providers: [inherited] })).tried,
      ).toEqual([{ model: "auto" }]);
    }),
  );

  it.effect("refuses settings that need a named model", () =>
    Effect.gen(function* () {
      const { hook } = rankingHook([OPUS]);
      for (const extra of [
        { options: [{ id: "effort", value: "low" }] },
        { userNamedModel: true },
      ]) {
        const refused = yield* resolveWith(hook, { model: "auto", ...extra }).pipe(Effect.flip);
        expect(refused.message).toContain("Name a model to set anything else.");
      }
    }),
  );

  it.effect("forwards parentModel to the router for cross-maker review selection", () =>
    Effect.gen(function* () {
      const { asked, hook } = rankingHook([OPUS, NEON, ASTRA]);
      const result = yield* resolveWith(
        hook,
        { model: "auto" },
        { role: "review", parentModel: ASTRA },
      );
      expect(result.resolved?.model).toBe(OPUS);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.parentModel).toBe(ASTRA);
      expect(asked[0]?.taskKind).toBe("review");
    }),
  );

  it.effect(
    "holds a backup-only account while its primary looks momentarily unavailable, and releases it once genuinely out",
    () =>
      Effect.gen(function* () {
        const weekly = (usedPercent: number, limited?: boolean) => ({
          checkedAt: "2026-12-22T00:00:00.000Z",
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini · Weekly",
              kind: "weekly" as const,
              modelIds: [NEON],
              usedPercent,
              ...(limited === undefined ? {} : { limited }),
              resetsAt: "2026-12-29T00:00:00.000Z",
            },
          ],
        });
        const pro = antigravity({
          instanceId: ProviderInstanceId.make("antigravity_pro"),
          displayName: "Google Pro",
          backupFor: ProviderInstanceId.make("antigravity"),
          usageLimits: weekly(10),
        });
        const { hook } = rankingHook([NEON, OPUS]);
        const pickOn = (ultra: ServerProvider) =>
          resolveWith(hook, { model: "auto" }, { providers: [ultra, pro, claude()] }).pipe(
            Effect.map(({ resolved }) => resolved),
          );

        // Momentary unavailability states on Google Ultra must NOT unlock backup-only Google Pro.
        const momentaryStates: ReadonlyArray<Partial<ServerProvider>> = [
          // Boot probe still running
          { installed: false, status: "warning", auth: { status: "unknown" }, models: [] },
          // Health-check timeout / refreshing
          { status: "error", refreshing: true, usageLimits: weekly(30) },
          // One-off local health-check error while installed and signed in
          { status: "error", usageLimits: weekly(30) },
          // Transient 5-minute burst cooldown while weekly still has room
          {
            usageLimits: weekly(30),
            recentFailure: {
              kind: "usage_limit",
              occurredAt: "1970-01-01T00:00:00.000Z",
              resetAt: "1970-01-01T00:05:00.000Z",
              message: "Try again in 5m",
            },
          },
        ];
        for (const state of momentaryStates) {
          const picked = yield* pickOn(antigravity(state));
          expect(picked?.providerInstanceId).toBe("claudeAgent");
        }

        // Genuine exhaustion or sign-out/disable DOES release Google Pro.
        const outStates: ReadonlyArray<Partial<ServerProvider>> = [
          { usageLimits: weekly(100, true) },
          { auth: { status: "unauthenticated" } },
          { enabled: false },
          {
            recentFailure: {
              kind: "billing_error",
              occurredAt: "1970-01-01T00:00:00.000Z",
              outOfCredit: true,
              message: "Out of credit",
            },
          },
        ];
        for (const state of outStates) {
          const picked = yield* pickOn(antigravity(state));
          expect(picked?.providerInstanceId).toBe("antigravity_pro");
        }
      }),
  );
});
