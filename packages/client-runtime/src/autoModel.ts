/**
 * "Auto" for new chats: the server that owns the chat picks its model from the first message.
 *
 * A client never holds a model called "auto". A draft, and the device's memory of what was last
 * used, keep a real model plus a flag saying Auto was the choice; the real model travels with the
 * send and is what the chat starts on when the server cannot choose. Every client shares this
 * module so Auto is offered, remembered and described the same way.
 */
import {
  type AutoModelReport,
  type AutoModelRoute,
  ProviderInstanceId,
  type ExecutionEnvironmentCapabilities,
  type HarnessDefaultsState,
  type ServerProvider,
  type ThreadAutoModel,
} from "@t3tools/contracts";
import { startableHarnesses } from "@t3tools/shared/harnessDefaults";
import {
  formatModelSlugName,
  isReasoningOptionId,
  isReasoningSelectDescriptor,
} from "@t3tools/shared/model";

import { composerModelName, retainedModelDisplay } from "./composerModelDisplay.ts";
import { scoreModelPickerSearch } from "./modelSearch.ts";

export const AUTO_MODEL_LABEL = "Auto";
export const AUTO_MODEL_DESCRIPTION = "Picks a model for each new chat";
/** The same row in a chat that already runs: a chat keeps its model, so Auto opens a new one. */
export const AUTO_MODEL_NEW_CHAT_DESCRIPTION = "Opens a new chat and picks its model";

/** Whether this server can pick a new chat's model. Without it, clients show no Auto at all. */
export function autoModelAvailable(
  config:
    | {
        readonly environment: {
          readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "autoModelRouting">;
        };
      }
    | null
    | undefined,
): boolean {
  return config?.environment.capabilities.autoModelRouting === true;
}

/**
 * Whether Auto heads every model list. Off, a search for it finds it, and its star keeps it in
 * Favorites. The build for a friend sets this to true; it is the only line that differs.
 */
export const AUTO_MODEL_ALWAYS_LISTED: boolean = false;

/** Auto's star, saved among the favorite models under a name no model has. */
export const AUTO_MODEL_FAVORITE = {
  driver: "auto",
  instanceId: ProviderInstanceId.make("auto"),
  slug: "auto",
};

/** Whether the list on screen has the Auto row. A search finds it by its name, as it does a model. */
export function autoModelListed(input: {
  readonly search: string;
  /** The list shows the favorites. */
  readonly inFavorites: boolean;
  readonly starred: boolean;
}): boolean {
  if (input.search.trim() === "")
    return AUTO_MODEL_ALWAYS_LISTED || (input.inFavorites && input.starred);
  return (
    scoreModelPickerSearch(
      { name: AUTO_MODEL_LABEL, driverKind: "", providerDisplayName: "" },
      input.search,
    ) !== null
  );
}

/**
 * Whether an unsent chat is on Auto. The draft's own choice wins; a draft without one follows
 * what was last used, except where Settings names a default harness, which outranks the last
 * used model for new chats and so outranks a last used Auto too.
 */
export function draftUsesAutoModel(input: {
  readonly available: boolean;
  /** True: Auto. False: a model. Undefined: nothing chosen in, or copied into, this draft. */
  readonly draft: boolean | undefined;
  readonly lastUsed: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly harnessDefaults: Pick<HarnessDefaultsState, "defaultHarness"> | null | undefined;
}): boolean {
  if (!input.available) return false;
  if (input.draft !== undefined) return input.draft;
  return (
    input.lastUsed &&
    !startableHarnesses(input.providers).some(
      (provider) => provider.instanceId === input.harnessDefaults?.defaultHarness,
    )
  );
}

type AutoModelProviders = ReadonlyArray<Pick<ServerProvider, "instanceId" | "enabled" | "models">>;

const autoRouteModel = (route: AutoModelRoute, providers: AutoModelProviders) =>
  providers
    .find((provider) => provider.instanceId === route.instanceId)
    ?.models.find((entry) => entry.slug === route.model);

/** A model's short name, which still reads after its account or the model itself has gone. */
function autoRouteName(route: AutoModelRoute, providers: AutoModelProviders): string {
  return composerModelName(
    autoRouteModel(route, providers) ??
      retainedModelDisplay(route.instanceId, route.model) ?? {
        name: formatModelSlugName(route.model),
      },
  );
}

/** Auto's record while a chat or subagent still runs what it picked, whichever account that is on. */
export function currentAutoPick(
  autoModel: ThreadAutoModel | undefined,
  model: string | null | undefined,
): ThreadAutoModel | undefined {
  return autoModel?.modelSelection.model === model ? autoModel : undefined;
}

/**
 * What Auto did, in one line: "Auto picked Opus 5.6 · Extra high for design work". It names the
 * model the chat or subagent started on, whatever it runs on now.
 */
export function autoModelNote(autoModel: ThreadAutoModel, providers: AutoModelProviders): string {
  if (!autoModel.picked) return "Auto used your usual model";
  const { options } = autoModel.modelSelection;
  const descriptor = autoRouteModel(
    autoModel.modelSelection,
    providers,
  )?.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  const effort = options?.find(
    (option) => option.id === descriptor?.id || isReasoningOptionId(option.id),
  )?.value;
  const choice = descriptor?.options.find((option) => option.id === effort)?.label ?? effort;
  return [
    `Auto picked ${autoRouteName(autoModel.modelSelection, providers)}`,
    ...(typeof choice === "string" ? [` · ${effortInWords(choice)}`] : []),
    ...(autoModel.work === undefined ? [] : [` for ${autoModel.work}`]),
  ].join("");
}

const effortInWords = (label: string) =>
  /^(?:extra[ _-]?high|xhigh)$/i.test(label)
    ? "Extra high"
    : label.charAt(0).toUpperCase() + label.slice(1);

/** The main reason for a pick, as a short sentence. Null for one this client does not know. */
export function autoModelReason(autoModel: ThreadAutoModel): string | null {
  switch (autoModel.picked ? autoModel.because : undefined) {
    case "preference":
      return "It's preferred for this kind of work";
    case "results":
      return "It does well at this kind of work";
    case "room":
      return "Its plan has room left";
    case "trial":
      return "Auto is trying it on this kind of work";
    default:
      return null;
  }
}

/** Why a subagent runs on its model, beside a card that already names the model. */
export function autoModelSubagentNote(autoModel: ThreadAutoModel): string {
  if (!autoModel.picked) return "Auto used your usual model";
  const reason = autoModelReason(autoModel);
  return [
    `Auto picked ${autoModel.work === undefined ? "its model" : `it for ${autoModel.work}`}`,
    ...(reason === null ? [] : [reason]),
  ].join(". ");
}

/** Too few picks to say how Auto is doing. */
const AUTO_MODEL_REPORT_MIN = 10;

/** One line for Settings, such as "24 picks this month, 21 kept. You change it most for coding." */
export function autoModelReportLine(report: AutoModelReport | null | undefined): string | null {
  if (!report || report.picks < AUTO_MODEL_REPORT_MIN) return null;
  const kept = report.kept === report.picks ? "all kept" : `${report.kept} kept`;
  return [
    `${report.picks} picks this month, ${kept}.`,
    ...(report.mostChanged.length === 0
      ? []
      : [`You change it most for ${report.mostChanged.join(" and ")}.`]),
  ].join(" ");
}

/** What the model menu of a chat that Auto started says and offers. */
export interface AutoModelMenu {
  /** The one line at the top of the menu. */
  readonly line: string;
  readonly reason: string | null;
  /** The chat still runs Auto's pick, so its model carries the quiet Auto tag. */
  readonly onPick: boolean;
  /** Something new to see: `line` offers a stronger model than Auto's light pick, once. */
  readonly grown: boolean;
  /** Models to offer right under the line, best first. More than the menu shows. */
  readonly routes: ReadonlyArray<AutoModelRoute>;
}

/**
 * Null for a chat that did not start on Auto. After a manual switch the line stays, as history,
 * and Auto's own pick joins the offered models so that one click goes back to it.
 */
export function autoModelMenu(input: {
  readonly autoModel: ThreadAutoModel | undefined;
  /** What the chat runs on now. */
  readonly model: string;
  readonly providers: AutoModelProviders;
}): AutoModelMenu | null {
  const { autoModel, model, providers } = input;
  if (autoModel === undefined) return null;
  const onPick = currentAutoPick(autoModel, model) !== undefined;
  const { outgrown } = autoModel;
  const grown =
    outgrown !== undefined &&
    outgrown.seen !== true &&
    onPick &&
    autoRouteModel(outgrown, providers) !== undefined;
  const seen = new Set([model]);
  const routes = [
    ...(outgrown === undefined ? [] : [outgrown]),
    autoModel.modelSelection,
    ...(autoModel.runnerUps ?? []),
  ].flatMap((route) => {
    if (seen.has(route.model)) return [];
    seen.add(route.model);
    return [{ instanceId: route.instanceId, model: route.model }];
  });
  return {
    line: grown
      ? `This has grown: ${autoRouteName(outgrown, providers)} would suit it better`
      : autoModelNote(autoModel, providers),
    reason: grown ? null : autoModelReason(autoModel),
    onPick,
    grown,
    routes,
  };
}
