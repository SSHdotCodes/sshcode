/**
 * ModelRoutingHook — optional server-side hook for local model routing suggestions,
 * preference recording, passive routing signals, and Auto decision shadowing.
 *
 * Wired through the package subpath import `#model-routing-extension`, which
 * resolves to a no-op default when no optional extension package is installed.
 */
import type {
  AutoModelDecision,
  AutoModelReport,
  AutoModelWhy,
  ServerProvider,
  SubagentRankingsSnapshot,
  SubagentTaskKind,
} from "@t3tools/contracts";
import type { supersessionsForAgents } from "@t3tools/shared/modelRankings";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  createModelRoutingHook,
  extensionAnswersFile as rawExtensionAnswersFile,
  extensionMcpTools as rawExtensionMcpTools,
  extensionRpcGroup,
  makeExtensionRpcLayer,
} from "#model-routing-extension";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SubagentRankings } from "../subagentRankings/SubagentRankings.ts";
import { withQaModelRoute } from "./qaModelRoute.ts";

/**
 * Names and describes the optional extension's preference tool. The server builds and
 * registers the tool itself: only McpHttpServer registers `/mcp` tools, with their access
 * declared.
 */
export interface ModelRoutingExtensionMcpTools {
  readonly toolName: string;
  readonly title: string;
  readonly purpose: string;
  readonly description: string;
}

export const extensionMcpTools: ModelRoutingExtensionMcpTools | null = rawExtensionMcpTools;

/**
 * The extension's answers file under the state folder, such as the user's model picks.
 * Null without an extension.
 */
export const extensionAnswersFile: string | null = rawExtensionAnswersFile;

/**
 * Optional read-only baseline copy of `extensionAnswersFile` carried from a primary host.
 * The extension reads it beside local answers and never writes it.
 */
export const MODEL_ROUTING_ANSWERS_BASELINE = "model-routing-answers-mac.json";
export { extensionRpcGroup, makeExtensionRpcLayer };

export const CAPABILITIES_SUGGEST_DEADLINE = Duration.millis(1500);

export type ModelRoutingMode = "cost_effective" | "speed" | "balanced" | "power";
export type ModelRoutingSessionKind = "main_chat" | "subagent";

export type ModelRoutingPreferences = Readonly<
  Record<string, { readonly hiddenModels?: ReadonlyArray<string> }>
>;

export interface ModelRoutingHost {
  readonly stateDir: string;
  /** Optional read-only answers baseline path (`MODEL_ROUTING_ANSWERS_BASELINE`); absent when unset. */
  readonly answersBaseline?: string;
  readonly getProviders?: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly getModelPreferences?: Effect.Effect<ModelRoutingPreferences | undefined>;
  readonly getSubagentRankings?: Effect.Effect<SubagentRankingsSnapshot | undefined>;
}

export interface ModelRoutingSuggestInput {
  readonly prompt: string;
  readonly mode?: ModelRoutingMode;
  readonly sessionKind: ModelRoutingSessionKind;
  readonly taskKind?: SubagentTaskKind | undefined;
  readonly attachmentCount?: number;
  /** Kinds of things attached to a new chat's message or linked in it (`ComposerContextKind`). */
  readonly attached?: ReadonlyArray<string> | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /**
   * Every account, also those that cannot start now. Only here does a plan that has run out show,
   * and a newer release on an account at its limit.
   */
  readonly catalog?: ReadonlyArray<ServerProvider>;
  readonly now?: number;
  readonly modelPreferences?: ModelRoutingPreferences;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<string>;
  /** The lead chat asking, so the extension can tie a later delegation to this pick. */
  readonly parentThreadId?: string | undefined;
  /** The checkout the lead selected for this task. */
  readonly repositoryPath?: string | undefined;
  /** The lead chat's model, used to steer auto-picked reviews to another maker. */
  readonly parentModel?: string | undefined;
  /** Only looking: don't remember this pick as one a delegation will follow. */
  readonly preview?: boolean | undefined;
}

export interface ModelRoutingSuggestion {
  readonly routerPick: string;
  /** The pick and its backup. A listing asked for only this pick shows just these. */
  readonly routes?: ReadonlyArray<{ readonly instanceId: string; readonly model: string }>;
  /** Why, and what came next, for the app to show. */
  readonly why?: AutoModelWhy;
  readonly recommendationId?: string | undefined;
  /** The router's own name for the kind of work; "general" when the prompt asks for none. */
  readonly domain: string;
  readonly latencyMs: number;
}

export interface ModelRoutingShadowInput {
  readonly text: string;
  readonly attachmentCount: number;
  readonly autoDecision: AutoModelDecision;
}

export interface ModelRoutingPreferenceInput {
  readonly scope: string;
  readonly prefer: string;
  readonly over: string;
  readonly reason?: string | undefined;
}

export interface ModelRoutingPreferenceResult {
  readonly entry: {
    readonly taskKind: string;
    readonly winner: string;
    readonly loser: string;
    readonly at: number;
  };
  readonly totalAnswered: number;
}

export interface ModelRoutingHookShape {
  readonly enabled: boolean;
  /** False once an installed router turned out not to load. Absent: `enabled` says it all. */
  readonly available?: Effect.Effect<boolean>;
  /** Starts checks of old limits readings. A pick does not wait for them; the next one has them. */
  readonly refreshLimits?: Effect.Effect<void>;
  /** Loads the router ahead of a pick. It unloads by itself when nothing asks. */
  readonly prepare?: Effect.Effect<void>;
  readonly suggest: (
    input: ModelRoutingSuggestInput,
  ) => Effect.Effect<ModelRoutingSuggestion | null>;
  readonly shadowAutoDecision: (input: ModelRoutingShadowInput) => Effect.Effect<void>;
  /** Model and route ids for Usage, without asking the decision model. */
  readonly usageExclusions?: Effect.Effect<
    Omit<NonNullable<AutoModelReport["modelPicks"]>, "byWork">
  >;
  /** Whether the owner wants no agent to pick this model (on this account) of its own accord. */
  readonly rulesOut?: (model: string, instanceId?: string) => boolean;
  /**
   * `supersessionsForAgents` as this extension sees it: it may keep an older version in use a
   * little longer.
   */
  readonly retiredVersions?: typeof supersessionsForAgents;
  readonly recordPreference?: (
    input: ModelRoutingPreferenceInput,
  ) => Effect.Effect<ModelRoutingPreferenceResult, { readonly message: string }>;
  readonly observeModelSwitch?: (input: {
    readonly threadId: string;
    readonly previousModel: string;
    readonly nextModel: string;
    /** What the chat was working on. The extension reads the kind of job from it, no more. */
    readonly message?: string | undefined;
    /** The model they moved away from was Auto's pick. */
    readonly fromAuto?: boolean | undefined;
  }) => Effect.Effect<void>;
  /** The owner started a chat of their own on this model (picker receipt required). */
  readonly observeChatStarted?: (input: {
    readonly threadId: string;
    readonly model: string;
  }) => Effect.Effect<void>;
  readonly observeSubagentCancelled?: (input: {
    readonly parentThreadId: string;
    readonly taskId: string;
    readonly model: string;
    readonly taskKind?: SubagentTaskKind | undefined;
  }) => Effect.Effect<void>;
  readonly observeSubagentDelegated?: (input: {
    readonly parentThreadId: string;
    readonly model: string;
    readonly taskKind?: SubagentTaskKind | undefined;
    readonly taskId?: string | undefined;
    readonly recommendationId?: string | undefined;
    readonly prompt?: string | undefined;
    /** Auto picked this model itself: nobody chose it over another. */
    readonly byAuto?: boolean | undefined;
  }) => Effect.Effect<void>;
  /** A lead started a subagent on a model of its own choice and said what Auto could not know. */
  readonly recordLeadOverride?: (input: {
    readonly parentThreadId: string;
    readonly taskId: string;
    readonly taskKind?: SubagentTaskKind | undefined;
    readonly domain: string;
    readonly recommendedModel: string;
    readonly chosenModel: string;
    readonly reason: string;
  }) => Effect.Effect<void>;
}

export class ModelRoutingHook extends Context.Service<ModelRoutingHook, ModelRoutingHookShape>()(
  "t3/modelRouting/ModelRoutingHook",
) {}

const INACTIVE_HOOK: ModelRoutingHookShape = ModelRoutingHook.of({
  enabled: false,
  suggest: () => Effect.succeed(null),
  shadowAutoDecision: () => Effect.void,
});

export const layerInactive = Layer.succeed(ModelRoutingHook, INACTIVE_HOOK);

let preferenceToolActive = false;

/** True only while a live server runtime has mounted an extension preference tool. */
export const isPreferenceToolActive = () => preferenceToolActive;

export const layer = Layer.effect(
  ModelRoutingHook,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const rankings = yield* Effect.serviceOption(SubagentRankings);
    const path = yield* Path.Path;
    const extension = yield* createModelRoutingHook({
      stateDir: config.stateDir,
      answersBaseline: path.join(config.stateDir, MODEL_ROUTING_ANSWERS_BASELINE),
      ...(Option.isSome(providerRegistry)
        ? { getProviders: providerRegistry.value.getProviders }
        : {}),
      ...(Option.isSome(serverSettings)
        ? {
            getModelPreferences: serverSettings.value.getSettings.pipe(
              Effect.map((settings) => settings.providerModelPreferences ?? undefined),
              Effect.orElseSucceed(() => undefined),
            ),
          }
        : {}),
      ...(Option.isSome(rankings)
        ? {
            getSubagentRankings: rankings.value
              .getSnapshot()
              .pipe(Effect.orElseSucceed(() => undefined)),
          }
        : {}),
    });
    const hook = yield* withQaModelRoute(extension);
    if (extensionMcpTools !== null && hook.recordPreference !== undefined) {
      preferenceToolActive = true;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          preferenceToolActive = false;
        }),
      );
    }
    return Option.isNone(providerRegistry)
      ? hook
      : { ...hook, refreshLimits: providerRegistry.value.refreshStaleUsageLimits() };
  }),
);
