/**
 * "Auto": the local model router picks the model for a new chat, or for a subagent whose lead
 * asked for `model: "auto"`. Nothing is ever stored as running on "auto": both resolve to a real
 * account and model before the chat exists.
 *
 * The router sits behind `ModelRoutingHook`. Without it there is no Auto at all.
 */
import {
  OrchestratorMcpFailure,
  type AutoModelRoute,
  type AutoModelWhy,
  type ChatAttachment,
  type ModelSelection,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpSubagentTarget,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskRole,
  type ProjectId,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type SubagentTaskKind,
  type ThreadAutoModel,
} from "@t3tools/contracts";
import { accountPool, afterReset, usageWindowsForModel } from "@t3tools/shared/accountBalance";
import { isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import { findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import { audioInputKind } from "@t3tools/shared/audioInput";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  isImageReferencesOnly,
  plainContextText,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { getProviderOptionCurrentValue, isReasoningSelectDescriptor } from "@t3tools/shared/model";
import { supersessionsForAgents } from "@t3tools/shared/modelRankings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { startableProviders } from "../provider/accountRefusal.ts";
import { withoutOldVerdicts } from "../provider/usageLimitFreshness.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { canHear, type Hearing } from "./hearing.ts";
import { forSoundMaking } from "./soundMaking.ts";
import * as ModelRoutingHook from "./ModelRoutingHook.ts";
import { namedModels } from "./namedModels.ts";

/** What a lead passes as `target.model` to have the router choose. */
export const AUTO_MODEL = "auto";

type Model = ServerProvider["models"][number];

type RoutingSettings = Pick<
  ServerSettings,
  "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
> &
  Partial<Pick<ServerSettings, "balanceAccounts">>;

export interface SuggestModelInput {
  readonly prompt: string;
  readonly sessionKind: ModelRoutingHook.ModelRoutingSessionKind;
  readonly taskKind?: SubagentTaskKind | undefined;
  readonly imageCount: number;
  /** Only models that can hear will do. */
  readonly hearing?: Hearing | undefined;
  /** Kinds of things attached to the message or linked in it. */
  readonly attached?: ReadonlyArray<string> | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: RoutingSettings;
  readonly projectId: ProjectId | null;
  /** Instances this server has an adapter for. Leave out for another computer's catalog. */
  readonly orchestrationCapableInstanceIds?: ReadonlySet<string>;
  readonly parentThreadId?: string | undefined;
  readonly repositoryPath?: string | undefined;
  readonly parentModel?: string | undefined;
  /** Models already spoken for: council members should not all be the same one. */
  readonly without?: ReadonlySet<string> | undefined;
  /** The only models to pick from, where the lead or the user gave a list. */
  readonly among?: ((model: Model) => boolean) | undefined;
  /** Models (or accounts for a model) that agents must not pick on their own. */
  readonly rulesOut?: ((model: string, instanceId?: string) => boolean) | undefined;
  /** Only looking: the pick is not waiting for a delegation. */
  readonly preview?: boolean | undefined;
}

/** No person waits on a subagent's pick, and a router still loading beats refusing the lead. */
export const SUBAGENT_DEADLINE = Duration.seconds(5);

/** Router work that is late, failed or empty reads as undefined. */
export const withinRouterDeadline = <A, E, R>(
  effect: Effect.Effect<A | null | undefined, E, R>,
  deadline: Duration.Duration = ModelRoutingHook.CAPABILITIES_SUGGEST_DEADLINE,
): Effect.Effect<A | undefined, never, R> =>
  effect.pipe(
    Effect.timeoutOption(deadline),
    Effect.map((answer) => Option.getOrUndefined(answer) ?? undefined),
    Effect.catchCause(() => Effect.succeed(undefined)),
  );

/**
 * The models a new session could really start on now, without those that can't see or hear what it
 * brings. A plan an old reading calls used up stays, as the last choice.
 */
const candidatesFor = (input: Omit<SuggestModelInput, "prompt" | "sessionKind">, now: number) =>
  startableProviders({
    ...input,
    now,
    // The router's cards call every model able to see; the catalog knows the ones that can't.
    accepts: (provider, model) =>
      !usageWindowsForModel(withoutOldVerdicts(provider, now), model.slug).some((window) =>
        isUsageWindowLimited(afterReset(window, now)),
      ) &&
      (input.hearing === undefined || canHear(provider, model, input.hearing)) &&
      (input.imageCount === 0 || model.capabilities?.imageInput !== false) &&
      input.among?.(model) !== false &&
      input.without?.has(model.slug) !== true &&
      input.rulesOut?.(model.slug, provider.instanceId) !== true,
  }).map((provider) => withoutOldVerdicts(provider, now));

/** With balancing off, work stays on the account last used, while that one can take it. */
const accountToKeep = (
  settings: RoutingSettings,
  candidates: ReadonlyArray<ServerProvider>,
  asked: Parameters<typeof accountPool>[1],
  lastUsed: string | undefined,
) =>
  settings.balanceAccounts === false
    ? accountPool(candidates, asked).find(({ instanceId }) => instanceId === lastUsed)
    : undefined;

const askRouter = (
  hook: ModelRoutingHook.ModelRoutingHookShape,
  input: SuggestModelInput,
  candidates: ReadonlyArray<ServerProvider>,
  now: number,
) => {
  // Also without a candidate: an old reading may be what rules the plans out.
  const refreshLimits = Effect.ignoreCause(hook.refreshLimits ?? Effect.void);
  if (candidates.length === 0) return Effect.as(refreshLimits, null);
  return Effect.andThen(
    refreshLimits,
    hook.suggest({
      prompt: input.prompt,
      mode: "balanced",
      sessionKind: input.sessionKind,
      taskKind: input.taskKind,
      ...(input.imageCount === 0 ? {} : { attachmentCount: input.imageCount }),
      ...(input.attached === undefined || input.attached.length === 0
        ? {}
        : { attached: input.attached }),
      providers: candidates,
      catalog: input.providers,
      now,
      modelPreferences: input.settings.providerModelPreferences ?? {},
      ...(input.orchestrationCapableInstanceIds === undefined
        ? {}
        : { orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds }),
      parentThreadId: input.parentThreadId,
      ...(input.repositoryPath === undefined ? {} : { repositoryPath: input.repositoryPath }),
      ...(input.parentModel === undefined ? {} : { parentModel: input.parentModel }),
      ...(input.preview === true ? { preview: true } : {}),
    }),
  );
};

const suggestWithCandidates = (
  hook: ModelRoutingHook.ModelRoutingHookShape,
  input: SuggestModelInput,
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const candidates = forSoundMaking(input.prompt, candidatesFor(input, now));
    return { candidates, suggestion: yield* askRouter(hook, input, candidates, now) };
  });

/** Asks the router about the models a new session could start on, and no others. */
export const suggestModel = (
  hook: ModelRoutingHook.ModelRoutingHookShape,
  input: SuggestModelInput,
) => suggestWithCandidates(hook, input).pipe(Effect.map(({ suggestion }) => suggestion));

const TASK_KIND_BY_ROLE: Partial<Record<OrchestratorMcpTaskRole, SubagentTaskKind>> = {
  implementation: "code",
  test: "code",
  design: "ui",
  review: "review",
  research: "research",
};

export const taskKindForRole = (
  role: OrchestratorMcpTaskRole | undefined,
): SubagentTaskKind | undefined => (role === undefined ? undefined : TASK_KIND_BY_ROLE[role]);

const refuse = (code: OrchestratorMcpFailure["code"], message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code, message }));

/** How many of a lead's attachment paths are images a model must be able to see. */
export const imagePathCount = (paths: ReadonlyArray<string> | undefined) =>
  paths?.filter((path) => /\.(?:png|jpe?g|webp|gif)$/i.test(path)).length ?? 0;

/**
 * With an account or harness named, "auto" is that provider's own model id (Cursor has one). A
 * list of models leaves the choice among them to Auto too.
 */
export const asksForAuto = (target: Partial<OrchestratorMcpSubagentTarget> | undefined) =>
  (target?.model ?? (target?.models?.length ? AUTO_MODEL : undefined)) === AUTO_MODEL &&
  target?.providerInstanceId === undefined &&
  target?.driverKind === undefined;

/** Some models fill in every field: an empty list beside a named model or account says nothing. */
const withoutEmptyList = (
  target: OrchestratorMcpSubagentTarget | undefined,
): OrchestratorMcpSubagentTarget | undefined => {
  if (target?.models?.length !== 0) return target;
  const { models: _empty, ...rest } = target;
  return Object.values(rest).some((value) => value !== undefined) ? rest : target;
};

/** The record a chat or subagent keeps of the pick it started on. */
export const autoPickRecord = (
  modelSelection: ModelSelection,
  why: AutoModelWhy | undefined,
): ThreadAutoModel => ({ picked: true, modelSelection, ...why });

/** The router's reasons once its first choice could not start and `backup` ran instead. */
const whyBackup = (why: AutoModelWhy | undefined, backup: string): AutoModelWhy => {
  const { because: _because, light: _light, runnerUps = [], ...rest } = why ?? {};
  return { ...rest, runnerUps: runnerUps.filter(({ model }) => model !== backup) };
};

const BECAUSE: Readonly<Record<string, string>> = {
  preference: "the user prefers it",
  results: "it has done best",
  room: "its plan has the most room",
  trial: "it is new and on trial",
};

/** What a lead that named another model without a reason hears instead of a started subagent. */
export const objection = (pick: string, why: AutoModelWhy | undefined): string => {
  const because = why?.because === undefined ? undefined : BECAUSE[why.because];
  return `Auto would pick ${pick}${why?.work === undefined ? "" : ` for ${why.work}`}${
    because === undefined ? "" : ` (${because})`
  }. It knows the user's preferences, each model's results and live plan limits. Omit target, or repeat with modelReason: what Auto can't know.`;
};

/** Why the user's own rules keep agents from naming `model`; undefined when they may. */
export const ruledOutPick = (
  hook: ModelRoutingHook.ModelRoutingHookShape | undefined,
  target: OrchestratorMcpTarget | undefined,
  model: string | undefined = target?.model,
  instanceId: string | undefined = target?.providerInstanceId,
): string | undefined => {
  if (
    model === undefined ||
    target?.userNamedModel === true ||
    hook?.rulesOut?.(model, instanceId) !== true
  )
    return undefined;
  const ruledOut = hook.rulesOut(model) ? model : `${model} on ${instanceId}`;
  return `The user's preferences rule out ${ruledOut} as an agent's own pick. Omit target and Auto picks, or name another model. Pass target.userNamedModel: true only when the user asked for ${ruledOut} by name.`;
};

/**
 * The versions agents leave for a newer one. A model ruled out on one account alone is no
 * replacement there; one ruled out everywhere still makes its older versions old. An extension
 * may keep a version it still gives work to.
 */
export const retiredForAgents = (
  hook: ModelRoutingHook.ModelRoutingHookShape | undefined,
  providers: ReadonlyArray<ServerProvider>,
) =>
  (hook?.retiredVersions ?? supersessionsForAgents)(
    providers,
    ({ slug }, { instanceId }) =>
      hook?.rulesOut?.(slug, instanceId) === true && hook.rulesOut(slug) !== true,
  );

/**
 * The account for a model a lead named without one, where the lead's own account has no such
 * model: the router knows whose plan covers it and which has room. Undefined leaves the target be.
 */
const accountForNamedModel = (
  hook: ModelRoutingHook.ModelRoutingHookShape | undefined,
  input: Omit<SuggestModelInput, "prompt" | "sessionKind" | "taskKind"> & {
    readonly inheritedInstanceId: ProviderInstanceId | undefined;
    readonly task: string;
    readonly role?: OrchestratorMcpTaskRole | undefined;
    readonly sessionKind?: ModelRoutingHook.ModelRoutingSessionKind;
  },
  target: OrchestratorMcpTarget | undefined,
) => {
  const model = target?.model;
  const inherited = input.providers.find((p) => p.instanceId === input.inheritedInstanceId);
  if (
    hook?.enabled !== true ||
    model === undefined ||
    target?.providerInstanceId !== undefined ||
    target?.driverKind !== undefined ||
    inherited === undefined ||
    inherited.models.some(({ slug }) => slug === model)
  )
    return Effect.succeed(undefined);
  return withinRouterDeadline(
    suggestModel(hook, {
      ...input,
      among: (candidate) => candidate.slug === model,
      rulesOut: target?.userNamedModel === true ? undefined : hook.rulesOut,
      prompt: input.task,
      sessionKind: input.sessionKind ?? "subagent",
      taskKind: taskKindForRole(input.role),
      preview: true,
    }),
    SUBAGENT_DEADLINE,
  ).pipe(
    Effect.map((suggestion) => {
      const route = suggestion?.routes?.find(
        (candidate) =>
          candidate.model === model &&
          (target?.userNamedModel === true ||
            hook.rulesOut?.(candidate.model, candidate.instanceId) !== true),
      );
      return route === undefined ? undefined : ProviderInstanceId.make(route.instanceId);
    }),
  );
};

/**
 * Resolves an agent's target through `resolve`, naming the router's pick first when it asked for
 * `model: "auto"`; `resolve` then also gets the router's reasons, to keep with what it starts. A
 * pick that `resolve` refuses gives way to the router's backup, once and only here: a subagent
 * that has started keeps its model. Any other target passes through.
 */
export const resolveSubagentTarget = <A, R>(
  hook: ModelRoutingHook.ModelRoutingHookShape | undefined,
  input: Omit<SuggestModelInput, "prompt" | "sessionKind" | "taskKind"> & {
    readonly target: OrchestratorMcpSubagentTarget | undefined;
    /** Re-read the local snapshot after a pick. A remote catalog belongs to its own computer. */
    readonly currentProviders?: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly inheritedInstanceId: ProviderInstanceId | undefined;
    readonly task: string;
    readonly role?: OrchestratorMcpTaskRole | undefined;
    /** A chat of its own is picked for as one the user starts, not as a subagent. */
    readonly sessionKind?: ModelRoutingHook.ModelRoutingSessionKind;
  },
  resolve: (
    target: OrchestratorMcpTarget | undefined,
    why?: AutoModelWhy,
    providers?: ReadonlyArray<ServerProvider>,
  ) => Effect.Effect<A, OrchestratorMcpFailure, R>,
): Effect.Effect<A, OrchestratorMcpFailure, R> =>
  Effect.gen(function* () {
    const target = withoutEmptyList(input.target);
    // Here, so that it holds on whichever computer the subagent runs.
    const ruledOut = ruledOutPick(hook, target);
    if (ruledOut !== undefined) return yield* refuse("model_unavailable", ruledOut);
    if (target?.models !== undefined && target.models.length === 0)
      return yield* refuse("invalid_request", "`models` must list at least one model.");
    if (target?.models?.length && !asksForAuto(target))
      return yield* refuse(
        "invalid_request",
        "`models` leaves the pick and the account to Auto. Pass it alone, or name one model.",
      );
    if (target === undefined || !asksForAuto(target)) {
      const account = yield* accountForNamedModel(hook, input, target);
      return yield* resolve(
        account === undefined ? target : { ...target, providerInstanceId: account },
      );
    }
    if (hook?.enabled !== true) {
      const inherited = input.providers.find((p) => p.instanceId === input.inheritedInstanceId);
      return !target.models?.length && inherited?.models.some((model) => model.slug === AUTO_MODEL)
        ? yield* resolve(target)
        : yield* refuse(
            "model_unavailable",
            target.models?.length
              ? "Auto is not available here to pick from `models`. Name one model."
              : `No model "${AUTO_MODEL}" here. Name a model.`,
          );
    }
    if (target.options !== undefined || target.userNamedModel || target.userNamedAccount)
      return yield* refuse(
        "invalid_request",
        `"${AUTO_MODEL}" picks the model and uses the user's effort for it. Name a model to set anything else.`,
      );
    const named = target.models?.length ? namedModels(target.models, input.providers) : undefined;
    // Leaving one out in silence would look as if Auto had passed it over.
    if (named !== undefined && named.unknown.length > 0)
      return yield* refuse(
        "model_unavailable",
        `No model here goes by ${named.unknown.map((name) => `"${name}"`).join(", ")}. orchestrator_capabilities lists them.`,
      );
    let late = false;
    const routed = yield* withinRouterDeadline(
      suggestWithCandidates(hook, {
        ...input,
        among: named?.includes,
        rulesOut: hook.rulesOut,
        prompt: input.task,
        sessionKind: input.sessionKind ?? "subagent",
        taskKind: taskKindForRole(input.role),
        // A start keeps its own reasons. Were it remembered as advice, a refused one would be taken
        // for what the lead was told about its next task.
        preview: true,
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => (late = true)))),
      SUBAGENT_DEADLINE,
    );
    // Many picks at once wait for each other. A lead that names a model then does without what
    // the router knows, and the next try is likely to work.
    if (late)
      return yield* refuse("model_unavailable", "Auto took too long. Try again, or name a model.");
    // Rebalancing must keep the same requirements (images, hearing, sound tools and model list).
    // The limits check started with the pick may already have reported a spent plan.
    const suggestion = routed?.suggestion;
    const providers =
      input.currentProviders && suggestion?.routes?.length
        ? yield* input.currentProviders
        : input.providers;
    const candidates =
      providers === input.providers
        ? (routed?.candidates ?? [])
        : forSoundMaking(
            input.task,
            candidatesFor(
              {
                ...input,
                providers,
                rulesOut: hook.rulesOut,
                among: target.models?.length
                  ? namedModels(target.models, providers).includes
                  : undefined,
              },
              yield* Clock.currentTimeMillis,
            ),
          );
    const domain = suggestion?.domain.trim();
    const why = { ...suggestion?.why, ...(domain && domain !== "general" ? { domain } : {}) };
    const [pick, backup] = (suggestion?.routes ?? []).flatMap((route, index) => {
      const provider = candidates.find(({ instanceId }) => instanceId === route.instanceId);
      if (!provider?.models.some(({ slug }) => slug === route.model)) return [];
      const asked = { instanceId: provider.instanceId, model: route.model };
      const kept = accountToKeep(input.settings, candidates, asked, input.inheritedInstanceId);
      return [
        {
          target: { providerInstanceId: kept?.instanceId ?? asked.instanceId, model: route.model },
          why: index === 0 ? why : whyBackup(why, route.model),
        },
      ];
    });
    if (pick === undefined)
      return yield* refuse(
        "model_unavailable",
        named !== undefined
          ? "Auto can start none of these models on this task now. Name one, or leave the list out."
          : input.hearing === undefined
            ? "Auto found no model for this task. Name one."
            : "No model that can hear audio is free now. Name one to go ahead without listening.",
      );
    return yield* resolve(pick.target, pick.why, candidates).pipe(
      Effect.catch((refusal) =>
        backup === undefined
          ? Effect.fail(refusal)
          : resolve(backup.target, backup.why, candidates).pipe(Effect.mapError(() => refusal)),
      ),
    );
  });

/**
 * What a lead's own delegate_task asks for with no target: Auto where a router picks. Naming
 * anything, even an effort, is a choice. With no pick the lead is told to name a model rather than
 * given its own, which could be the very model the router kept the brief away from.
 */
export const autoUnlessNamed = (
  routerOn: boolean,
  input: OrchestratorMcpDelegateTaskInput,
): OrchestratorMcpDelegateTaskInput =>
  !routerOn ||
  asksForAuto(input.target) ||
  Object.values(input.target ?? {}).some((value) => value !== undefined)
    ? input
    : { ...input, target: { model: AUTO_MODEL } };

const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

interface ChatModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/** The modes a chat runs in on this model: the chosen ones, or what switching to it by hand sets. */
export function modesOnModel(provider: ServerProvider, model: Model, chosen: ChatModes): ChatModes {
  const supported = provider.supportedRuntimeModes;
  const approvals = findAcpApprovalModes(model.capabilities?.optionDescriptors ?? [])?.approvals;
  const offered = RUNTIME_MODES.filter(
    (mode) =>
      (supported === undefined || supported.length === 0 || supported.includes(mode)) &&
      (approvals === undefined || approvals[mode] !== undefined),
  );
  return {
    runtimeMode: offered.includes(chosen.runtimeMode)
      ? chosen.runtimeMode
      : (offered[0] ?? chosen.runtimeMode),
    interactionMode:
      provider.showInteractionModeToggle === false ? "default" : chosen.interactionMode,
  };
}

export interface NewChatPick extends ChatModes {
  /** What the chat starts on. Its effort stays open, so the turn takes the person's usual one. */
  readonly modelSelection: ModelSelection;
  readonly autoModel: ThreadAutoModel;
}

export class AutoModel extends Context.Service<
  AutoModel,
  {
    /** Whether this server can pick models, so clients may offer Auto. */
    readonly available: Effect.Effect<boolean>;
    /** Gets the router ready while a new chat on Auto is being written. */
    readonly prepare: Effect.Effect<void>;
    /**
     * The model a new chat starts on, from its first message. Never fails and answers within the
     * router's deadline: without a pick the chat starts on `fallback`, just as it was sent.
     */
    readonly pickForNewChat: (
      input: ChatModes & {
        readonly projectId: ProjectId;
        readonly text: string;
        readonly attachments: ReadonlyArray<ChatAttachment>;
        readonly fallback: ModelSelection;
      },
    ) => Effect.Effect<NewChatPick>;
    /**
     * For a chat still on Auto's light pick: the stronger model its newest message calls for, or
     * null while the light one will do. Only plain requests for real work count, and only a model
     * that runs in the chat's own modes. Never fails, and changes nothing.
     */
    readonly strongerForFollowUp: (
      input: ChatModes & {
        readonly projectId: ProjectId;
        readonly text: string;
        readonly attachments: ReadonlyArray<ChatAttachment>;
        readonly current: ModelSelection;
      },
    ) => Effect.Effect<AutoModelRoute | null>;
  }
>()("t3/modelRouting/AutoModel") {}

const QUESTION =
  /^(?:how|what|why|when|where|who|which|is|are|was|were|does|do|did|should|has|have)\b/i;

/**
 * A message that clearly asks for work. "Yes, do that" says too little to judge a chat by, and a
 * question about hard work is still a question. Missing one is fine: the next message counts too.
 */
export const asksForWork = (text: string) => {
  const words = plainContextText(text).trim();
  return words.split(/\s+/).length >= 5 && !QUESTION.test(words);
};

/** Asks after a linked chat instead of asking for work: "how's it doing", "is it using subagents?" */
const ASKS_AFTER =
  /^(?:(?:how|what|where|who)(?:['’]?s|\s+(?:is|are|was|did))|is|are|was|did|does|has|have|any\s+(?:update|news|progress)|status|(?:can|could)\s+i\s+(?:see|view|check))\b/i;

/**
 * What a new chat is judged by. A linked chat's title says what that chat does, so a question
 * after it is judged without the title: "[Build a black hole simulation] how's it doing".
 */
const judgedText = (text: string) => {
  const plain = plainContextText(text);
  if (!collectComposerContextReferences(text).some(({ kind }) => kind === "thread")) return plain;
  const asked = plainContextText(
    replaceComposerContextReferences(text, ({ kind, label }) => (kind === "thread" ? "" : label)),
  );
  return asked.length <= 140 &&
    ASKS_AFTER.test(asked) &&
    !/\b(?:fix|make|build|add|change|improve|continue|finish)\b/i.test(asked)
    ? asked
    : plain;
};

/** For the record only: a provider left on its own effort is not sent one, but the picker shows it. */
const withShownEffort = (
  selection: ModelSelection,
  model: ServerProvider["models"][number],
): ModelSelection => {
  const effort = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  const value = getProviderOptionCurrentValue(effort);
  return effort === undefined ||
    typeof value !== "string" ||
    selection.options?.some(({ id }) => id === effort.id)
    ? selection
    : { ...selection, options: [...(selection.options ?? []), { id: effort.id, value }] };
};

const make = Effect.gen(function* () {
  const hook = yield* ModelRoutingHook.ModelRoutingHook;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;

  const pick = (input: Parameters<AutoModel["Service"]["pickForNewChat"]>[0]) =>
    Effect.gen(function* () {
      const prompt = judgedText(input.text);
      if (
        !hook.enabled ||
        prompt === "" ||
        prompt === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT ||
        isImageReferencesOnly(input.text)
      )
        return null;
      const settings = yield* serverSettings.getSettings;
      const now = yield* Clock.currentTimeMillis;
      const request = {
        prompt,
        sessionKind: "main_chat",
        imageCount: input.attachments.filter(({ type }) => type === "image").length,
        attached: [
          ...new Set<string>([
            ...input.attachments.map(({ type }) => type),
            ...collectComposerContextReferences(input.text).map(({ kind }) => kind),
          ]),
        ],
        providers: yield* registry.getProviders,
        settings,
        projectId: input.projectId,
        orchestrationCapableInstanceIds: new Set<string>(yield* adapters.list()),
      } as const;
      const hears = input.attachments.some((file) => audioInputKind(file) === "audio")
        ? candidatesFor({ ...request, hearing: "clips" }, now)
        : [];
      // Prefer accounts that run in the chosen modes, including when keeping the last account.
      const inChosenModes = (available: ReadonlyArray<ServerProvider>) => {
        const matching = available.flatMap((provider) => {
          const models = provider.models.filter((model) => {
            const modes = modesOnModel(provider, model, input);
            return (
              modes.runtimeMode === input.runtimeMode &&
              modes.interactionMode === input.interactionMode
            );
          });
          return models.length === 0 ? [] : [{ ...provider, models }];
        });
        return matching.length > 0 ? matching : available;
      };
      const offered = inChosenModes(
        forSoundMaking(prompt, hears.length > 0 ? hears : candidatesFor(request, now)),
      );
      const suggestion = yield* askRouter(hook, request, offered, now);
      if (!suggestion?.routes?.length) return null;
      const providers = yield* registry.getProviders;
      const candidates =
        providers === request.providers
          ? offered
          : inChosenModes(
              forSoundMaking(
                prompt,
                candidatesFor(
                  { ...request, providers, hearing: hears.length ? "clips" : undefined },
                  yield* Clock.currentTimeMillis,
                ),
              ),
            );
      /** The account and model behind a route, if a chat could start on it now. */
      const startable = (route: { readonly instanceId: string; readonly model: string }) => {
        const routed = candidates.find(({ instanceId }) => instanceId === route.instanceId);
        if (routed === undefined) return undefined;
        const asked = { instanceId: routed.instanceId, model: route.model };
        const kept = accountToKeep(settings, candidates, asked, input.fallback.instanceId);
        const provider = kept ?? routed;
        const model = provider.models.find(({ slug }) => slug === route.model);
        return model === undefined ? undefined : { asked, provider, model };
      };
      const [first] = suggestion.routes;
      for (const route of suggestion.routes) {
        const found = startable(route);
        if (found === undefined) continue;
        const { asked, provider, model } = found;
        const modelSelection = { ...asked, instanceId: provider.instanceId };
        const resolved = yield* registry.resolveTurnModelSelection(modelSelection);
        // Null: the model has no usual effort and needs one chosen by hand.
        if (resolved === null) continue;
        const { runnerUps, ...why } =
          (route === first ? suggestion?.why : whyBackup(suggestion?.why, route.model)) ?? {};
        const others = runnerUps?.flatMap((other) => {
          const open = startable(other);
          return open === undefined
            ? []
            : [{ instanceId: open.provider.instanceId, model: open.model.slug }];
        });
        return {
          domain: suggestion?.domain ?? "general",
          picked: {
            modelSelection,
            ...modesOnModel(provider, model, input),
            autoModel: autoPickRecord(withShownEffort(resolved, model), {
              ...why,
              ...(others === undefined ? {} : { runnerUps: others }),
            }),
          } satisfies NewChatPick,
        };
      }
      return null;
    });

  return AutoModel.of({
    available: hook.available ?? Effect.succeed(hook.enabled),
    prepare: hook.prepare ?? Effect.void,
    pickForNewChat: (input) =>
      withinRouterDeadline(pick(input)).pipe(
        Effect.map(
          (answer) =>
            answer?.picked ?? {
              modelSelection: input.fallback,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              autoModel: { picked: false, modelSelection: input.fallback },
            },
        ),
        Effect.withSpan("AutoModel.pickForNewChat"),
      ),
    strongerForFollowUp: ({ current, ...input }) =>
      !asksForWork(input.text)
        ? Effect.succeed(null)
        : withinRouterDeadline(pick({ ...input, fallback: current }), SUBAGENT_DEADLINE).pipe(
            Effect.map((answer) => {
              if (answer === undefined || answer.domain === "general") return null;
              const { modelSelection, autoModel, runtimeMode, interactionMode } = answer.picked;
              // `light` is false only when the router called this pick a stronger one.
              return autoModel.light === false &&
                modelSelection.model !== current.model &&
                runtimeMode === input.runtimeMode &&
                interactionMode === input.interactionMode
                ? { instanceId: modelSelection.instanceId, model: modelSelection.model }
                : null;
            }),
            Effect.withSpan("AutoModel.strongerForFollowUp"),
          ),
  });
});

export const layer = Layer.effect(AutoModel, make);
