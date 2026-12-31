import { useAccountName } from "../../hooks/useAccountName";
import { hasRuntimeModelCatalog } from "../../providerModels";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  AuthSettingsWriteScope,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ModelPickerChoice,
  type ModelCompaction,
  type EnvironmentId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  modelPickerRowRoute,
  hasVibeRoutes,
  findMakerModel,
  type MakerModel,
  type ModelRoute,
  type ModelRouteMemory,
  type ModelRouteRef,
  type ModelRouteSource,
  modelMakerForFamily,
  modelMakerSearchNames,
  modelRouteHasSlug,
  modelVendorFamily,
  makerUsesOf,
  orderMakerModelsByUse,
  orderMakersByUse,
  OTHER_MAKER_ID,
} from "@t3tools/client-runtime/model-makers";
import { readThreadShells } from "../../state/entities";
import {
  favoriteIdentity,
  favoritesByIdentity,
  pendingFavoritesAtom,
  planModelFavoriteToggle,
  setModelFavorite,
  withPendingFavorites,
} from "@t3tools/client-runtime/model-favorites";
import { favoriteConfigsAtom } from "../../state/modelFavorites";
import { environmentPresentations } from "../../state/presentation";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  favoriteMoveAnswered,
  favoriteMovePeer,
  favoriteMoveStarted,
  pickerFavoriteRefs,
  shownFavoriteOrder,
  type PendingFavoriteOrder,
} from "./modelPickerFavorites";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import {
  createModelPickerCatalog,
  resolveModelPickerFavorites,
} from "@t3tools/client-runtime/model-picker-catalog";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { providerHealthNotice } from "@t3tools/client-runtime/providerHealth";
import { formatProviderUpdateRequiredNotice } from "@t3tools/client-runtime/providerUpdateRequiredModels";
import { useNavigate } from "@tanstack/react-router";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { AsyncResult } from "effect/reactivity";
import {
  memo,
  type ReactNode,
  useMemo,
  useState,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { ArrowUpRightIcon, ChevronRightIcon, PlusIcon, RouteIcon } from "lucide-react";
import {
  AUTO_MODEL_DESCRIPTION,
  AUTO_MODEL_FAVORITE,
  AUTO_MODEL_LABEL,
  AUTO_MODEL_NEW_CHAT_DESCRIPTION,
  type AutoModelMenu,
  autoModelListed,
} from "@t3tools/client-runtime/auto-model";
import { ModelFavoriteButton, ModelListRow, SortableModelRow } from "./ModelListRow";
import {
  makerRailSelection,
  ModelPickerSidebar,
  type ModelPickerRailSelection,
} from "./ModelPickerSidebar";
import { ModelPickerRunsIn, type ModelPickerRunsInRoute } from "./ModelPickerRunsIn";
import { ModelPickerStackedColumnContext } from "./ModelPickerReasoningColumn";
import { readModelRouteMemory, saveModelRoute } from "../../modelRouteMemory";
import {
  accountRoomLabel,
  accountRouteStep,
  pickProviderPlanRoute,
  providerPlanGroupKey,
  rankAccountRoutes,
  routeStanding,
  sameAccountPool,
  type AccountRouteSession,
} from "@t3tools/client-runtime/account-routes";
import { getProviderStatusMessage, hasProviderSetup } from "./ProviderStatusBanner";
import {
  MODEL_PICKER_AUTO_KEY,
  modelKeyOfRow,
  modelPickerLegacySectionKey,
  modelPickerMacAppKey,
  modelPickerModelKey,
  modelPickerOfferKey,
  parseModelPickerLegacySectionKey,
  parseModelPickerMacAppKey,
  parseModelPickerModelKey,
} from "./modelPickerKeys";
import {
  listMakerRoutesFirst,
  makerNamedByQuery,
  makerRoutesBestFirst,
  modelPickerExactName,
  rankModelPickerSearch,
} from "@t3tools/client-runtime/model-search";
import { ModelManagerPanel, modelManagerHarnesses } from "./ModelManagerPanel";
import { parseModelRef, unlistedSearchedModel } from "@t3tools/shared/modelRefs";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxListVirtualized,
} from "../ui/combobox";
import { ModelEsque } from "./providerIconUtils";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import {
  environmentServerConfigsAtom,
  primaryServerKeybindingsAtom,
  serverEnvironment,
} from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMacApp } from "../macApps/useMacApp";
import {
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  prepareModelPreferencesPatch,
  useEnvironmentModelPreferences,
  useEnvironmentServerSettings,
  useUpdateEnvironmentModelPreferences,
} from "~/hooks/useSettings";
import { modelRankingTierLookup } from "@t3tools/shared/modelRankings";
import { reorderAccessibility } from "~/lib/reorderAccessibility";
import { cn } from "~/lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { RefreshIcon } from "../ui/refresh-icon";
import { InlineButton } from "../ui/button";
import { ListState } from "../ui/list-state";
import {
  isProviderInstancePickerReady,
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { moveFavoriteModel, providerModelKey, sortProviderModelItems } from "../../modelOrdering";

export function modelPickerEmptyState(searching: boolean, favorites: boolean, canAdd = false) {
  if (searching && canAdd) {
    return {
      title: "No harness lists this model yet",
      description: "Add it to one below.",
    };
  }
  if (searching) {
    return {
      title: "No matching models",
      description: "Try a shorter name or another provider.",
    };
  }
  if (favorites) {
    return {
      title: "No favorite models",
      description: "Star a model to keep it here.",
    };
  }
  return {
    title: "No models available",
    description: "Check your agents in Settings › Providers, then refresh.",
  };
}

export function resolveModelPickerSelectedModel(input: {
  driverKind: ProviderDriverKind | undefined;
  model: string;
  options: ReadonlyArray<ModelEsque>;
}) {
  if (input.driverKind === "antigravity" && input.model === ANTIGRAVITY_DEFAULT_MODEL) {
    const availableModels = input.options.filter(
      (option) => option.slug !== ANTIGRAVITY_DEFAULT_MODEL && !option.isUnavailable,
    );
    return (
      availableModels.find((option) => option.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      availableModels.find((option) => option.isDefault)
    );
  }
  return input.options.find((option) => option.slug === input.model);
}

export function shouldIncludeModelPickerOption(input: {
  readonly entry: ProviderInstanceEntry;
  readonly option: ModelEsque;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModel: string;
}): boolean {
  if (input.entry.driverKind === "antigravity" && input.option.slug === ANTIGRAVITY_DEFAULT_MODEL) {
    return false;
  }
  if (isProviderInstancePickerReady(input.entry)) return true;
  return (
    input.entry.enabled &&
    hasRuntimeModelCatalog(input.entry.driverKind) &&
    input.entry.instanceId === input.activeInstanceId &&
    input.option.slug === input.activeModel &&
    input.option.isUnavailable === true
  );
}

export function shouldOfferModelPickerSetup(
  entry: ProviderInstanceEntry,
  options: ReadonlyArray<ModelEsque>,
): boolean {
  return (
    entry.enabled &&
    entry.status !== "disabled" &&
    hasProviderSetup(entry.snapshot) &&
    (!isProviderInstancePickerReady(entry) || !options.some((option) => !option.isUnavailable))
  );
}

/** One picker row: a route (search, favorites) or a model with all its routes (a maker's list). */
type ModelPickerItem = {
  slug: string;
  name: string;
  /** The instance's own name for the model, matched by search ("z-ai/glm-5.3-flash"). */
  listedName: string;
  aliases?: ReadonlyArray<string> | undefined;
  subProvider?: string;
  badge?: "new";
  /** The maker's own row says Preview (`MakerModel.isPreview`), apart from New and Legacy. */
  isPreview?: boolean;
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  instanceDisplayName: string;
  /** The row's second line: the route ("Hermes · OpenRouter"), with how many more there are. */
  rowLabel: string;
  /** Who made the model ("Thinking Machines"), so search finds a maker's models. */
  makerLabel?: string;
  /** Other plans folded into this row so searching a plan name still finds the model. */
  planSearchLabels?: string;
  instanceAccentColor?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  continuationGroupKey?: string | undefined;
  isLegacy?: boolean | undefined;
  isUnavailable?: boolean | undefined;
  /** Routes whose favorite stars this row; a model row has several. */
  favoriteRefs: ReadonlyArray<ModelRouteRef>;
  disabledReason?: string | null;
};

/** A catalog model as one instance lists it, with what the picker needs to show and pick it. */
type PickerRouteSource = ModelRouteSource & {
  readonly compaction?: ModelCompaction;
  readonly instanceId: ProviderInstanceId;
  readonly entry: ProviderInstanceEntry;
  readonly option: ModelEsque;
  /** Why it can't be picked now (the harness isn't ready), or null. */
  readonly unavailableReason: string | null;
};

const routeRefKey = (ref: ModelRouteRef) => `${ref.instanceId}\u0000${ref.slug}`;

/**
 * Resolves any plan of a multi-plan provider to the single plan row shown in Favorites and Search, order-independently.
 */
export function foldPickerPlanRef<T extends ModelRouteSource>(input: {
  readonly ref: ModelRouteRef;
  readonly routeIndex: ReadonlyMap<
    string,
    { readonly model: MakerModel<T>; readonly route: ModelRoute<T> }
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly session: AccountRouteSession | null | undefined;
  readonly isRunnable: (route: ModelRoute<T>) => boolean;
  readonly routeMemory?: ModelRouteMemory | undefined;
}): ModelRouteRef {
  const hit = input.routeIndex.get(routeRefKey(input.ref));
  if (!hit) return input.ref;
  const groupKey = providerPlanGroupKey(hit.route);
  const group = hit.model.routes.filter((route) => providerPlanGroupKey(route) === groupKey);
  if (group.length < 2) return input.ref;
  const chosen = pickProviderPlanRoute(
    group,
    input.providers,
    input.session,
    input.isRunnable,
    input.routeMemory?.[hit.model.key]?.instanceId,
  );
  if (!chosen) return input.ref;
  const source =
    chosen.sources.find((candidate) => candidate.slug === input.ref.slug) ?? chosen.source;
  return { instanceId: source.instanceId, slug: source.slug };
}

/**
 * Resolves the single browsing route for a maker model. Passing the active route through
 * `accountStep` keeps browsing, Search, and Favorites on the exact same plan chooser
 * (pinned/running chats stay put; unpinned new chats show the balancer's pick).
 */
export function resolvePickerBrowsingRoute<T extends ModelRouteSource>(input: {
  readonly model: MakerModel<T>;
  readonly activeMakerModel: MakerModel<T> | null;
  readonly activeRef: ModelRouteRef;
  readonly lastUsed?: ModelRouteMemory[string] | undefined;
  readonly isAvailable: (route: ModelRoute<T>) => boolean;
  readonly accountStep?: ReturnType<typeof accountRouteStep<T>> | undefined;
}): ModelRoute<T> | null {
  const activeRoute =
    input.model === input.activeMakerModel
      ? input.model.routes.find((route) => modelRouteHasSlug(route, input.activeRef))
      : undefined;
  if (activeRoute) {
    if (!input.accountStep) return activeRoute;
    const available = input.model.routes.filter(input.isAvailable);
    const candidates = available.length > 0 ? available : input.model.routes;
    return (
      input.accountStep(
        activeRoute,
        candidates,
        input.model.routes,
        input.lastUsed?.instanceId,
        input.model,
      ) ?? activeRoute
    );
  }
  return modelPickerRowRoute(input.model, {
    lastUsed: input.lastUsed,
    isAvailable: input.isAvailable,
    account: input.accountStep,
  });
}

/**
 * Folds flat search items for multi-plan providers (2+ plans) to one row per model per
 * provider, collapsing any starred effort alias (e.g. `…-max`) into the single folded row.
 * Single-plan providers keep starred effort aliases as separate searchable items.
 */
export function foldPickerSearchItems<
  T extends { readonly instanceId: string; readonly slug: string },
  S extends ModelRouteSource,
>(input: {
  readonly items: ReadonlyArray<T>;
  readonly routeIndex: ReadonlyMap<
    string,
    {
      readonly model: MakerModel<S>;
      readonly route: ModelRoute<S>;
      readonly planGroupKey: string;
    }
  >;
  readonly planGroupsByKey?: ReadonlyMap<string, ReadonlyArray<ModelRoute<S>>> | undefined;
  readonly accountRef: (ref: ModelRouteRef) => ModelRouteRef;
}): ReadonlyArray<T> {
  const listed = new Set(input.items.map((item) => routeRefKey(item)));
  const chosenBySlot = new Map<string, T>();
  for (const item of input.items) {
    const shown = input.accountRef({ instanceId: item.instanceId, slug: item.slug });
    if (shown.instanceId !== item.instanceId && listed.has(routeRefKey(shown))) {
      continue;
    }
    const refKey = routeRefKey(item);
    const hit = input.routeIndex.get(refKey);
    const planCount = hit
      ? (input.planGroupsByKey?.get(hit.planGroupKey)?.length ??
        hit.model.routes.filter(
          (candidate) => providerPlanGroupKey(candidate) === providerPlanGroupKey(hit.route),
        ).length)
      : 1;
    // Only collapse effort aliases when the provider genuinely has 2+ plans; a single-plan
    // provider keeps its starred effort alias (e.g. Opus 5.5 Max) in search results.
    const slotKey = hit && planCount >= 2 ? hit.planGroupKey : refKey;
    const existing = chosenBySlot.get(slotKey);
    if (!existing || (hit && planCount >= 2 && hit.route.source.slug === item.slug)) {
      chosenBySlot.set(slotKey, item);
    }
  }
  return [...chosenBySlot.values()];
}

/**
 * Collects route sources for enabled instances plus any kept (running/pinned) instance so
 * a temporarily disabled or unavailable pinned plan still enters plan folding instead of
 * silently falling through to a sibling plan.
 */
export function collectPickerRouteSources(input: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModel: string;
  readonly keptInstanceId: ProviderInstanceId | null;
  readonly matchesLockedProvider: (
    entry: Pick<ProviderInstanceEntry, "driverKind" | "continuationGroupKey">,
  ) => boolean;
}): PickerRouteSource[] {
  const out: PickerRouteSource[] = [];
  for (const entry of input.instanceEntries) {
    const isKeptInstance =
      input.keptInstanceId !== null && entry.instanceId === input.keptInstanceId;
    const visible = isProviderInstancePickerVisible(entry);
    if ((!visible && !isKeptInstance) || !input.matchesLockedProvider(entry)) continue;
    const providerProblem = !visible
      ? `${entry.displayName} is disabled.`
      : isProviderInstancePickerReady(entry)
        ? null
        : getProviderStatusMessage(entry.snapshot);
    const familyBySlug = indexModelFamilies(entry.models);
    const compactions = new Map(
      entry.snapshot.models.flatMap((m) =>
        m.capabilities?.compaction ? [[m.slug, m.capabilities.compaction] as const] : [],
      ),
    );
    const seenSlugs = new Set<string>();
    const entryOptions = input.modelOptionsByInstance.get(entry.instanceId) ?? [];
    const optionsForEntry: ReadonlyArray<ModelEsque> =
      isKeptInstance &&
      input.activeModel.length > 0 &&
      !entryOptions.some((option) => option.slug === input.activeModel)
        ? [
            ...entryOptions,
            {
              slug: input.activeModel,
              name:
                entry.models.find((model) => model.slug === input.activeModel)?.name ??
                input.activeModel,
              isUnavailable: true,
            },
          ]
        : entryOptions;
    for (const option of optionsForEntry) {
      if (seenSlugs.has(option.slug)) continue;
      seenSlugs.add(option.slug);
      if (entry.driverKind === "antigravity" && option.slug === ANTIGRAVITY_DEFAULT_MODEL) {
        continue;
      }
      // A saved row keeps the model's name during a catalog gap, but it can't start a pick.
      const unavailableReason =
        providerProblem ??
        (option.isUnavailable ? `${entry.displayName} doesn't list this model right now.` : null);
      const compaction = compactions.get(option.slug);
      out.push({
        ...(compaction ? { compaction } : {}),
        instanceId: entry.instanceId,
        driver: entry.driverKind,
        instanceName: entry.displayName,
        slug: option.slug,
        name: option.name,
        subProvider: option.subProvider,
        family: familyBySlug.get(option.slug),
        isLegacy: option.isLegacy,
        entry,
        option,
        unavailableReason,
      });
    }
  }
  return out;
}

/** Chats the user started, for putting the makers they use most at the top of the rail. */
/** The rail entries in order; arrows cycle through them. */
export function adjacentModelPickerProvider(input: {
  rails: ReadonlyArray<ModelPickerRailSelection>;
  selected: ModelPickerRailSelection;
  direction: 1 | -1;
}): ModelPickerRailSelection {
  const rails: ReadonlyArray<ModelPickerRailSelection> =
    input.rails.length > 0 ? input.rails : ["favorites"];
  const index = rails.indexOf(input.selected);
  return rails[
    index < 0
      ? input.direction === 1
        ? 0
        : rails.length - 1
      : (index + input.direction + rails.length) % rails.length
  ]!;
}

const EMPTY_MODEL_JUMP_LABELS = new Map<string, string>();
const EMPTY_OFFERS: ReadonlyArray<ModelPickerItem> = [];
const MAX_OFFERS = 3;
const MODEL_LIST_ESTIMATED_ITEM_SIZE = 52;
const FAVORITE_DRAG_MODIFIERS = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];

function ModelListSeparator() {
  return <div className="h-0.5" />;
}

export const ModelPickerContent = memo(function ModelPickerContent(props: {
  environmentId: EnvironmentId | null;
  /** Offers Auto (`autoModelListed`) on a server that can pick. */
  onSelectAuto?: (() => void) | undefined;
  /** This chat already runs, so Auto opens a new one: it answers a search but joins no list. */
  autoOpensChat?: boolean | undefined;
  /** The chat is on Auto; `model` is then only what it falls back to. */
  autoSelected?: boolean | undefined;
  /** How Auto started this running chat: a line and the other models it could have picked. */
  autoMenu?: AutoModelMenu | null | undefined;
  /** The instance currently selected in the composer (combobox "value"). */
  activeInstanceId: ProviderInstanceId;
  model: string;
  /** The composer selection's options. */
  activeModelOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
  selectedModels?: ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }>;
  onToggleModel?: (instanceId: ProviderInstanceId, model: string) => void;
  /**
   * When set, the picker is locked to the given driver kind — typically
   * because the user is editing a previously-sent message and can't change
   * which driver served the turn. Only routes through instances of that kind
   * (and continuation group) are offered.
   */
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  /** All configured provider instances in display order. */
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  /**
   * The chat this pick is for, where the user has two accounts of one provider. A running
   * chat keeps its account when its model changes: another account would re-read the chat
   * without its cache. Absent for pickers that set a default instead of starting work.
   */
  accountSession?: "new" | "running" | undefined;
  /** The accounts a running chat has a conversation on, the latest first (`chatAccounts`). */
  usedInstanceIds?: ReadonlyArray<string> | undefined;
  /** A new chat's model opens on the account with the most to spare, and says so. */
  balanceAccounts?: boolean | undefined;
  /** The user picked a new chat's account by name: it is kept while other models are tried. */
  accountPinned?: boolean | undefined;
  keybindings?: ResolvedKeybindingsConfig;
  /** Model options per instance, keyed by `ProviderInstanceId`. */
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  /** The selected model's effort levels, shown beside the list under Runs in. */
  reasoningColumn?: ReactNode;
  terminalOpen: boolean;
  onRequestClose?: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (
    instanceId: ProviderInstanceId,
    model: string,
    options?: ReadonlyArray<ProviderOptionSelection>,
    /** True when the pick named the account (a Runs in row), not only the model. */
    accountPick?: boolean,
    effort?: ModelPickerChoice["effort"],
  ) => void;
}) {
  const {
    keybindings: providedKeybindings,
    modelOptionsByInstance,
    instanceEntries,
    getModelDisabledReason,
    onInstanceModelChange,
    onToggleModel,
    onSelectAuto,
  } = props;
  const accountName = useAccountName();
  const autoSelected = onSelectAuto !== undefined && props.autoSelected === true;
  const [searchQuery, setSearchQuery] = useState("");
  // Asks every provider for its current models, so a new release shows up now.
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, "Refresh models");
  const [refreshingEnvironments, setRefreshingEnvironments] = useState<readonly EnvironmentId[]>(
    [],
  );
  const refreshingModels =
    props.environmentId !== null && refreshingEnvironments.includes(props.environmentId);
  const [modelManagerOpen, setModelManagerOpen] = useState(false);
  const refreshModels = useCallback(() => {
    const environmentId = props.environmentId;
    if (environmentId === null || refreshingModels) return;
    setRefreshingEnvironments((current) => [...current, environmentId]);
    void refreshProviders({
      environmentId,
      input: { refreshModels: true, catalogOnly: true, omitProviders: true },
    }).finally(() =>
      setRefreshingEnvironments((current) => current.filter((id) => id !== environmentId)),
    );
  }, [props.environmentId, refreshProviders, refreshingModels]);
  const [showTopScrollFade, setShowTopScrollFade] = useState(false);
  const [showBottomScrollFade, setShowBottomScrollFade] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<LegendListRef | null>(null);
  const pickerContentRef = useRef<HTMLDivElement>(null);
  const highlightedModelKeyRef = useRef<string | null>(null);
  const { favorites } = useEnvironmentModelPreferences(props.environmentId);
  const serverSettings = useEnvironmentServerSettings(props.environmentId);
  const countedFavoriteConfigs = useAtomValue(favoriteConfigsAtom(props.environmentId));
  const saveModelPreferences = useUpdateEnvironmentModelPreferences(props.environmentId);
  // A dragged favorite keeps its new place until the saved order arrives.
  const [pendingFavoriteOrder, setPendingFavoriteOrder] = useState<PendingFavoriteOrder<
    (typeof favorites)[number]
  > | null>(null);
  const favoriteOrderShown = shownFavoriteOrder(pendingFavoriteOrder, favorites);
  const savedFavoritesRef = useRef(favorites);
  useEffect(() => {
    savedFavoritesRef.current = favorites;
  }, [favorites]);
  // A star changes on the click, before every computer has saved it.
  const pendingFavorites = useAtomValue(pendingFavoritesAtom);
  const { configs: favoriteConfigs, favorites: orderedFavorites } = useMemo(
    () =>
      withPendingFavorites(
        countedFavoriteConfigs,
        props.environmentId,
        favoriteOrderShown,
        pendingFavorites,
      ),
    [countedFavoriteConfigs, favoriteOrderShown, pendingFavorites, props.environmentId],
  );
  const activeEntry = props.instanceEntries.find(
    (entry) => entry.instanceId === props.activeInstanceId,
  );
  // Memoized so the React Compiler knows the resolved model is settled: it otherwise assumes the
  // helpers below may change it, cannot keep the memos that depend on it, and skips the picker.
  const activeModel = useMemo(
    () =>
      resolveModelPickerSelectedModel({
        driverKind: activeEntry?.driverKind,
        model: props.model,
        options: modelOptionsByInstance.get(props.activeInstanceId) ?? [],
      }),
    [activeEntry?.driverKind, modelOptionsByInstance, props.activeInstanceId, props.model],
  );
  const activeModelSlug =
    activeModel?.slug ?? (props.model === ANTIGRAVITY_DEFAULT_MODEL ? "" : props.model);
  const activeModelKey = autoSelected
    ? MODEL_PICKER_AUTO_KEY
    : activeModelSlug
      ? modelPickerModelKey(props.activeInstanceId, activeModelSlug)
      : null;
  const selectedModelKeys = useMemo(
    () =>
      props.selectedModels?.map((selection) => {
        const entry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
        const model = resolveModelPickerSelectedModel({
          driverKind: entry?.driverKind,
          model: selection.model,
          options: modelOptionsByInstance.get(selection.instanceId) ?? [],
        });
        return modelPickerModelKey(selection.instanceId, model?.slug ?? selection.model);
      }),
    [instanceEntries, modelOptionsByInstance, props.selectedModels],
  );
  const selectedModelKeySet = useMemo(
    () => new Set(selectedModelKeys ?? (activeModelKey ? [activeModelKey] : [])),
    [selectedModelKeys, activeModelKey],
  );
  const activeInstanceHasSelectableUnavailableModel =
    activeEntry !== undefined &&
    (modelOptionsByInstance.get(props.activeInstanceId) ?? []).some((option) =>
      shouldIncludeModelPickerOption({
        entry: activeEntry,
        option,
        activeInstanceId: props.activeInstanceId,
        activeModel: activeModelSlug,
      }),
    ) &&
    !isProviderInstancePickerReady(activeEntry);
  const activeInstanceNeedsSetup =
    props.onOpenProviderSetup !== undefined &&
    activeEntry !== undefined &&
    shouldOfferModelPickerSetup(
      activeEntry,
      modelOptionsByInstance.get(props.activeInstanceId) ?? [],
    );
  const isLocked = props.lockedProvider !== null;
  const matchesLockedProvider = useCallback(
    (entry: Pick<ProviderInstanceEntry, "driverKind" | "continuationGroupKey">): boolean => {
      if (props.lockedProvider === null) return true;
      if (entry.driverKind !== props.lockedProvider) return false;
      if (!props.lockedContinuationGroupKey) return true;
      return entry.continuationGroupKey === props.lockedContinuationGroupKey;
    },
    [props.lockedContinuationGroupKey, props.lockedProvider],
  );

  // A running chat or hand-picked pin keeps its plan represented even if temporarily disabled/unavailable.
  const keptInstanceId =
    props.accountSession === "running" || props.accountPinned === true
      ? props.activeInstanceId
      : null;

  // Every enabled instance's models as routes, plus a disabled pinned/running plan so folding preserves it.
  const allRouteSources = useMemo(
    () =>
      collectPickerRouteSources({
        instanceEntries,
        modelOptionsByInstance,
        activeInstanceId: props.activeInstanceId,
        activeModel: activeModelSlug,
        keptInstanceId,
        matchesLockedProvider,
      }),
    [
      activeModelSlug,
      instanceEntries,
      keptInstanceId,
      matchesLockedProvider,
      modelOptionsByInstance,
      props.activeInstanceId,
    ],
  );
  const activeRef = useMemo(
    () => ({ instanceId: props.activeInstanceId, slug: activeModelSlug }),
    [activeModelSlug, props.activeInstanceId],
  );
  const favoriteRefs = useMemo(
    () =>
      pickerFavoriteRefs(
        onSelectAuto === undefined ? allRouteSources : [...allRouteSources, AUTO_MODEL_FAVORITE],
        favoritesByIdentity(favoriteConfigs, props.environmentId, orderedFavorites),
        orderedFavorites,
        props.environmentId,
      ),
    [allRouteSources, favoriteConfigs, onSelectAuto, orderedFavorites, props.environmentId],
  );
  const catalog = useMemo(
    () =>
      createModelPickerCatalog(allRouteSources, {
        providers: instanceEntries.map((entry) => entry.snapshot),
        providerInstances: serverSettings?.providerInstances,
        selected: [
          activeRef,
          ...(props.selectedModels ?? []).map((selection) => ({
            instanceId: selection.instanceId,
            slug: selection.model,
          })),
        ],
        favorites: favoriteRefs.allRefs,
        search: searchQuery,
      }),
    [
      activeRef,
      allRouteSources,
      favoriteRefs,
      instanceEntries,
      props.selectedModels,
      searchQuery,
      serverSettings?.providerInstances,
    ],
  );
  const { sources: routeSources, groups: makerGroups } = catalog;
  /** Every listed slug → its model, route, and same-provider plan group (indexed once). */
  const { routeIndex, planGroupsByKey } = useMemo(() => {
    const index = new Map<
      string,
      {
        model: MakerModel<PickerRouteSource>;
        route: ModelRoute<PickerRouteSource>;
        planGroupKey: string;
      }
    >();
    const planGroups = new Map<string, Array<ModelRoute<PickerRouteSource>>>();
    for (const group of makerGroups) {
      for (const model of group.models) {
        for (const route of model.routes) {
          const planGroupKey = `${model.key}\u0000${providerPlanGroupKey(route)}`;
          const list = planGroups.get(planGroupKey);
          if (list) list.push(route);
          else planGroups.set(planGroupKey, [route]);
          for (const source of route.sources) {
            index.set(routeRefKey(source), { model, route, planGroupKey });
          }
        }
      }
    }
    return { routeIndex: index, planGroupsByKey: planGroups };
  }, [makerGroups]);
  const [routeMemory, setRouteMemory] = useState(readModelRouteMemory);
  const routeDisabledReason = useCallback(
    (route: ModelRoute<PickerRouteSource>) =>
      route.source.unavailableReason ??
      getModelDisabledReason?.(route.source.instanceId, route.source.slug) ??
      null,
    [getModelDisabledReason],
  );
  const activeMakerModel = useMemo(
    () => findMakerModel(makerGroups, activeRef),
    [activeRef, makerGroups],
  );
  // Read once per opening, like the rail's order: limits must not move rows under the pointer.
  const [openedAt] = useState(() => Date.now());
  // Its models stay put while one is picked and its effort is set in the still open menu.
  const [autoMenu] = useState(() => props.autoMenu ?? null);
  const accountProviders = useMemo(
    () => instanceEntries.map((entry) => entry.snapshot),
    [instanceEntries],
  );
  const balancesAccounts = props.accountSession === "new" && props.balanceAccounts === true;
  const accountRouteSession = useMemo<AccountRouteSession | null>(
    () =>
      props.accountSession === undefined
        ? null
        : {
            now: openedAt,
            selection: {
              instanceId: props.activeInstanceId,
              model: activeModelSlug,
              options: props.activeModelOptions,
            },
            // A running chat keeps its account; so does a new chat put on one by name.
            instanceId:
              props.accountSession === "running" || props.accountPinned === true
                ? props.activeInstanceId
                : null,
            usedInstanceIds: props.usedInstanceIds,
            balance: props.balanceAccounts === true,
          },
    [
      activeModelSlug,
      props.activeModelOptions,
      openedAt,
      props.accountPinned,
      props.accountSession,
      props.activeInstanceId,
      props.balanceAccounts,
      props.usedInstanceIds,
    ],
  );
  const accountStep = useMemo(
    () =>
      accountRouteSession === null
        ? undefined
        : accountRouteStep<PickerRouteSource>(accountProviders, accountRouteSession),
    [accountProviders, accountRouteSession],
  );
  /** Fold each multi-plan provider group once per catalog snapshot for O(1) lookup in Search & Favorites. */
  const foldedPlanByGroupKey = useMemo(() => {
    const folded = new Map<string, ModelRoute<PickerRouteSource>>();
    for (const [planGroupKey, planGroup] of planGroupsByKey) {
      if (planGroup.length < 2) continue;
      const modelKey = planGroupKey.slice(0, planGroupKey.indexOf("\u0000"));
      const chosen = pickProviderPlanRoute(
        planGroup,
        accountProviders,
        accountRouteSession,
        (route) => routeDisabledReason(route) === null,
        routeMemory[modelKey]?.instanceId,
      );
      if (chosen) folded.set(planGroupKey, chosen);
    }
    return folded;
  }, [accountProviders, accountRouteSession, planGroupsByKey, routeDisabledReason, routeMemory]);
  /**
   * Search and favorites fold a provider's plans into one row on the plan the chat would use:
   * accounts are picked by name under Runs in only.
   */
  const accountRef = useCallback(
    (ref: ModelRouteRef): ModelRouteRef => {
      const hit = routeIndex.get(routeRefKey(ref));
      if (!hit) return ref;
      const chosen = foldedPlanByGroupKey.get(hit.planGroupKey);
      if (!chosen) return ref;
      const source =
        chosen.sources.find((candidate) => candidate.slug === ref.slug) ?? chosen.source;
      return { instanceId: source.instanceId, slug: source.slug };
    },
    [foldedPlanByGroupKey, routeIndex],
  );
  /** The route a model row picks: same plan chooser as Search and Favorites. */
  const rowRouteFor = useCallback(
    (model: MakerModel<PickerRouteSource>) =>
      resolvePickerBrowsingRoute({
        model,
        activeMakerModel,
        activeRef,
        lastUsed: routeMemory[model.key],
        isAvailable: (route) => routeDisabledReason(route) === null,
        accountStep,
      }),
    [accountStep, activeMakerModel, activeRef, routeDisabledReason, routeMemory],
  );

  // Read once per opening: the rail and model lists must not reorder under the pointer while chats update.
  const [makerUses] = useState(() => ({
    uses: makerUsesOf(readThreadShells()),
    now: Date.now(),
  }));
  const orderedMakerGroups = useMemo(
    () => orderMakerModelsByUse(makerGroups, makerUses.uses, allRouteSources, makerUses.now),
    [allRouteSources, makerGroups, makerUses],
  );
  const makers = useMemo(
    () =>
      orderMakersByUse(
        orderedMakerGroups.map((group) => group.maker),
        makerUses.uses,
        allRouteSources,
        makerUses.now,
      ),
    [allRouteSources, makerUses, orderedMakerGroups],
  );
  const railOrder = useMemo(
    (): ReadonlyArray<ModelPickerRailSelection> => [
      "favorites",
      ...makers.map((maker) => makerRailSelection(maker.id)),
    ],
    [makers],
  );
  const activeMakerRail = activeMakerModel ? makerRailSelection(activeMakerModel.makerId) : null;
  const [requestedRail, setRequestedRail] = useState<ModelPickerRailSelection>(() => {
    if (
      favoriteRefs.ordered.length > 0 &&
      !isLocked &&
      !activeInstanceHasSelectableUnavailableModel &&
      !activeInstanceNeedsSetup
    ) {
      return "favorites";
    }
    return activeMakerRail ?? "favorites";
  });
  // A maker can leave the rail (its last harness turned off); fall back to the active model's.
  const selectedInstanceId: ModelPickerRailSelection = railOrder.includes(requestedRail)
    ? requestedRail
    : (activeMakerRail ?? "favorites");
  const [openedRail] = useState(selectedInstanceId);
  const selectedMakerId = selectedInstanceId.startsWith("maker:")
    ? selectedInstanceId.slice("maker:".length)
    : null;
  const [expandedLegacyMakers, setExpandedLegacyMakers] = useState(
    () => new Set<string>(activeMakerModel?.isLegacy ? [activeMakerModel.makerId] : []),
  );
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);
  const keybindings = providedKeybindings ?? serverKeybindings;
  const navigate = useNavigate();
  const saveFavorites = useAtomCommand(serverEnvironment.updateSettings, "model favorites update");

  const focusSearchInput = useCallback(() => {
    searchInputRef.current?.focus({ preventScroll: true });
  }, []);

  const handleSelectInstance = useCallback(
    (selection: ModelPickerRailSelection) => {
      setRequestedRail(selection);
      window.requestAnimationFrame(() => {
        focusSearchInput();
      });
    },
    [focusSearchInput],
  );

  useLayoutEffect(() => {
    focusSearchInput();
    const frame = window.requestAnimationFrame(() => {
      focusSearchInput();
    });
    const timeout = window.setTimeout(() => {
      focusSearchInput();
    }, 0);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };
  }, [focusSearchInput]);

  const favoritesSet = useMemo(
    () => new Set(favoriteRefs.allRefs.map(routeRefKey)),
    [favoriteRefs],
  );
  const resolveFavorite = useCallback(
    (ref: ModelRouteRef) => {
      const target = catalog.resolveFavorite(ref);
      if (!target) return null;
      const hit = routeIndex.get(routeRefKey(target));
      if (hit && accountStep) {
        const available = hit.model.routes.filter((route) => routeDisabledReason(route) === null);
        const candidates = available.length > 0 ? available : hit.model.routes;
        const chosen = accountStep(
          hit.route,
          candidates,
          hit.model.routes,
          routeMemory[hit.model.key]?.instanceId,
          hit.model,
        );
        if (chosen) {
          const source =
            chosen.sources.find((candidate) => candidate.slug === target.slug) ?? chosen.source;
          return { instanceId: source.instanceId, slug: source.slug };
        }
      }
      return accountRef(target);
    },
    [accountRef, accountStep, catalog, routeDisabledReason, routeIndex, routeMemory],
  );
  const favoriteRoutes = useMemo(
    () => resolveModelPickerFavorites(favoriteRefs.ordered, resolveFavorite),
    [favoriteRefs, resolveFavorite],
  );
  const localFavoriteByTarget = useMemo(
    () =>
      new Map(
        resolveModelPickerFavorites(
          orderedFavorites.map(({ provider, model }) => ({ instanceId: provider, slug: model })),
          resolveFavorite,
        )
          .toReversed()
          .map(({ original, target }) => [routeRefKey(target), original]),
      ),
    [orderedFavorites, resolveFavorite],
  );
  const favoriteOrder = useMemo(
    () => [
      ...new Set(
        favoriteRoutes.map(({ target }) =>
          providerModelKey(target.instanceId as ProviderInstanceId, target.slug),
        ),
      ),
    ],
    [favoriteRoutes],
  );
  const resolvedFavoritesSet = useMemo(() => new Set(favoriteOrder), [favoriteOrder]);

  const entryByInstanceId = useMemo(
    () => new Map(instanceEntries.map((entry) => [entry.instanceId, entry])),
    [instanceEntries],
  );

  const selectableUnavailableInstanceIds = useMemo(() => {
    const instanceIds = new Set<ProviderInstanceId>();
    if (activeInstanceHasSelectableUnavailableModel) {
      instanceIds.add(props.activeInstanceId);
    }
    if (props.onOpenProviderSetup) {
      for (const entry of instanceEntries) {
        if (
          shouldOfferModelPickerSetup(entry, modelOptionsByInstance.get(entry.instanceId) ?? [])
        ) {
          instanceIds.add(entry.instanceId);
        }
      }
    }
    return instanceIds;
  }, [
    activeInstanceHasSelectableUnavailableModel,
    instanceEntries,
    modelOptionsByInstance,
    props.activeInstanceId,
    props.onOpenProviderSetup,
  ]);

  const favoriteOriginalsByTargetKey = useMemo(() => {
    const map = new Map<string, Array<ModelRouteRef>>();
    for (const { original, target } of favoriteRoutes) {
      const key = routeRefKey(target);
      const list = map.get(key);
      if (list) list.push(original);
      else map.set(key, [original]);
    }
    return map;
  }, [favoriteRoutes]);

  const itemForRoute = useCallback(
    (
      source: PickerRouteSource,
      name: string,
      rowLabel: string,
      favoriteRefs: ReadonlyArray<ModelRouteRef>,
    ): ModelPickerItem => {
      const combinedFavoriteRefs = new Map<string, ModelRouteRef>();
      for (const ref of favoriteRefs) {
        const key = routeRefKey(ref);
        combinedFavoriteRefs.set(key, ref);
        const originals = favoriteOriginalsByTargetKey.get(key);
        if (originals) {
          for (const original of originals) {
            combinedFavoriteRefs.set(routeRefKey(original), original);
          }
        }
      }
      return {
        slug: source.slug,
        name,
        listedName: source.name,
        aliases: source.option.shortName
          ? [source.option.shortName, ...(source.option.aliases ?? [])]
          : source.option.aliases,
        ...(source.option.subProvider ? { subProvider: source.option.subProvider } : {}),
        ...(source.option.badge ? { badge: source.option.badge } : {}),
        ...(source.option.isLegacy ? { isLegacy: true } : {}),
        ...(source.option.isUnavailable ? { isUnavailable: true } : {}),
        instanceId: source.instanceId,
        driverKind: source.entry.driverKind,
        instanceDisplayName: source.entry.displayName,
        rowLabel,
        ...(source.entry.accentColor ? { instanceAccentColor: source.entry.accentColor } : {}),
        ...(source.entry.acpRegistryAgentId
          ? { acpRegistryAgentId: source.entry.acpRegistryAgentId }
          : {}),
        ...(source.entry.acpRegistryIconUrl
          ? { acpRegistryIconUrl: source.entry.acpRegistryIconUrl }
          : {}),
        ...(source.entry.continuationGroupKey
          ? { continuationGroupKey: source.entry.continuationGroupKey }
          : {}),
        favoriteRefs: [...combinedFavoriteRefs.values()],
      };
    },
    [favoriteOriginalsByTargetKey],
  );

  const makerLabels = useMemo(
    () =>
      new Map(
        makerGroups
          .filter((group) => group.maker.id !== OTHER_MAKER_ID)
          .map((group) => [group.maker.id, modelMakerSearchNames(group.maker)] as const),
      ),
    [makerGroups],
  );
  /** Precompute multi-plan favorite refs and searchable labels (incl. alias names) once per group. */
  const planGroupMetaByKey = useMemo(() => {
    const meta = new Map<
      string,
      { readonly favoriteRefs: ReadonlyArray<ModelRouteRef>; readonly searchLabels: string }
    >();
    for (const [planGroupKey, planGroup] of planGroupsByKey) {
      if (planGroup.length < 2) continue;
      const favoriteRefs = planGroup.flatMap((candidate) => candidate.sources);
      const searchLabels = [
        ...new Set(
          planGroup.flatMap((candidate) => [
            candidate.source.entry.displayName,
            candidate.label,
            ...candidate.sources.flatMap((source) => [
              source.name,
              source.slug,
              source.option.shortName,
              ...(source.option.aliases ?? []),
            ]),
          ]),
        ),
      ].join(" ");
      meta.set(planGroupKey, { favoriteRefs, searchLabels });
    }
    return meta;
  }, [planGroupsByKey]);
  // Search and favorites list routes: one row per (model, harness, gateway), named alike.
  const flatModels = useMemo(() => {
    const out: ModelPickerItem[] = [];
    for (const source of routeSources) {
      if (
        source.unavailableReason !== null &&
        source.instanceId !== keptInstanceId &&
        !source.option.isUnavailable
      )
        continue;
      const hit = routeIndex.get(routeRefKey(source));
      if (!hit) continue;
      const isRouteSlug = hit.route.source === source;
      // Effort variants (`…-max`) list only when the user starred one.
      if (
        !isRouteSlug &&
        !resolvedFavoritesSet.has(providerModelKey(source.instanceId, source.slug))
      ) {
        continue;
      }
      const pair = hasVibeRoutes(hit.model);
      if (pair && searchQuery.trim()) {
        const chosen = rowRouteFor(hit.model);
        if (chosen && hit.route !== chosen) continue;
      }
      const groupMeta = planGroupMetaByKey.get(hit.planGroupKey);
      const planFavoriteRefs = groupMeta ? groupMeta.favoriteRefs : [source];
      out.push({
        ...itemForRoute(
          source,
          hit.model.name,
          pair && searchQuery.trim() ? hit.route.label + " +1" : hit.route.label,
          planFavoriteRefs,
        ),
        ...(source.unavailableReason !== null
          ? { isUnavailable: true, disabledReason: source.unavailableReason }
          : {}),
        ...(hit.model.isPreview ? { isPreview: true } : {}),
        ...(makerLabels.has(hit.model.makerId)
          ? { makerLabel: makerLabels.get(hit.model.makerId)! }
          : {}),
        ...(groupMeta ? { planSearchLabels: groupMeta.searchLabels } : {}),
      });
    }
    return out;
  }, [
    itemForRoute,
    keptInstanceId,
    makerLabels,
    planGroupMetaByKey,
    searchQuery,
    rowRouteFor,
    resolvedFavoritesSet,
    routeIndex,
    routeSources,
  ]);

  // What Auto could have picked instead, on the account this chat would use. Only on the list
  // the menu opens with: browsing a maker or searching shows just that.
  const offeredModels = useMemo((): ReadonlyArray<ModelPickerItem> => {
    if (autoMenu === null || searchQuery.trim() !== "" || selectedInstanceId !== openedRail)
      return EMPTY_OFFERS;
    const offers = new Map<string, ModelPickerItem>();
    for (const { instanceId, model: slug } of autoMenu.routes) {
      const hit = routeIndex.get(routeRefKey({ instanceId, slug }));
      if (!hit || offers.has(hit.model.key)) continue;
      const route = routeIndex.get(routeRefKey(accountRef(hit.route.source)))?.route ?? hit.route;
      if (routeDisabledReason(route) !== null) continue;
      offers.set(hit.model.key, {
        ...itemForRoute(
          route.source,
          hit.model.name,
          route.label,
          planGroupMetaByKey.get(hit.planGroupKey)?.favoriteRefs ?? route.sources,
        ),
        ...(hit.model.isPreview ? { isPreview: true } : {}),
      });
      if (offers.size === MAX_OFFERS) break;
    }
    return [...offers.values()];
  }, [
    accountRef,
    autoMenu,
    itemForRoute,
    openedRail,
    planGroupMetaByKey,
    routeDisabledReason,
    routeIndex,
    searchQuery,
    selectedInstanceId,
  ]);

  // A maker's list: one row per model, picking its best route.
  const makerModels = useMemo(() => {
    const group = orderedMakerGroups.find((candidate) => candidate.maker.id === selectedMakerId);
    if (!group) return [];
    const rows = group.models.flatMap((model): ModelPickerItem[] => {
      const route = rowRouteFor(model);
      if (!route) return [];
      const reasons = model.routes.map(routeDisabledReason);
      const chosenDisabledReason = routeDisabledReason(route);
      const keepChosenDisabled =
        keptInstanceId !== null &&
        route.source.instanceId === keptInstanceId &&
        chosenDisabledReason !== null;
      const more = model.routes.length - 1;
      const item = itemForRoute(
        route.source,
        model.name,
        more > 0 ? `${route.label} +${more}` : route.label,
        model.routes.flatMap((candidate) => candidate.sources),
      );
      return [
        {
          ...item,
          isLegacy: model.isLegacy,
          ...(model.isPreview ? { isPreview: true } : {}),
          isUnavailable:
            keepChosenDisabled ||
            model.routes.every((candidate) => candidate.source.option.isUnavailable),
          ...(model.routes.some((candidate) =>
            candidate.sources.some((source) => source.option.badge === "new"),
          )
            ? { badge: "new" as const }
            : {}),
          disabledReason: keepChosenDisabled
            ? chosenDisabledReason
            : reasons.every((reason) => reason !== null)
              ? reasons[0]!
              : null,
        },
      ];
    });
    // Starred models lead their maker's list; the rest keep their order by use.
    const starred = (item: ModelPickerItem) =>
      item.favoriteRefs.some((ref) => favoritesSet.has(routeRefKey(ref)));
    return [...rows.filter(starred), ...rows.filter((item) => !starred(item))];
  }, [
    favoritesSet,
    itemForRoute,
    keptInstanceId,
    orderedMakerGroups,
    routeDisabledReason,
    rowRouteFor,
    selectedMakerId,
  ]);

  const isSearching = searchQuery.trim().length > 0;
  // A pasted model page searches by its id; "Add <id> to …" appears when no harness lists it.
  const searchedRef = useMemo(() => parseModelRef(searchQuery), [searchQuery]);
  const rankingQuery =
    searchedRef !== null && searchedRef.source !== "id" ? searchedRef.id : searchQuery;
  const searchedModel = useMemo(
    () =>
      unlistedSearchedModel(
        searchQuery,
        allRouteSources.map((source) => source.slug),
      ),
    [allRouteSources, searchQuery],
  );
  const modelManagerHarnessEntries = useMemo(
    () => modelManagerHarnesses(instanceEntries),
    [instanceEntries],
  );
  const showSidebar = !isSearching && makers.length > 0;
  const instanceOrder = useMemo(
    () => instanceEntries.map((entry) => entry.instanceId),
    [instanceEntries],
  );
  const isFavoriteItem = useCallback(
    (item: ModelPickerItem) => item.favoriteRefs.some((ref) => favoritesSet.has(routeRefKey(ref))),
    [favoritesSet],
  );

  const filteredModels = useMemo(() => {
    if (isSearching) {
      // One row for a provider's accounts: the account the chat would use, collapsing effort
      // aliases only for true multi-plan providers (single-plan starred aliases stay visible).
      const searchable = foldPickerSearchItems({
        items: flatModels,
        routeIndex,
        planGroupsByKey,
        accountRef,
      });
      const ranked = rankModelPickerSearch(searchable, rankingQuery, (model) => ({
        name: model.name,
        slug: model.slug,
        shortName: model.listedName,
        aliases: model.aliases,
        ...(model.subProvider ? { subProvider: model.subProvider } : {}),
        driverKind: model.driverKind,
        providerDisplayName: `${model.instanceDisplayName} ${model.rowLabel} ${model.planSearchLabels ?? ""} ${model.makerLabel ?? ""}`,
        isFavorite: isFavoriteItem(model),
      }));
      // A maker or exact model search uses the same route order as browsing.
      const maker = makerNamedByQuery(makerGroups, rankingQuery);
      const models =
        maker?.models ??
        makerGroups.flatMap((group) =>
          group.models.filter((model) => modelPickerExactName(model.name, rankingQuery)),
        );
      const rows =
        models.length === 0
          ? ranked
          : listMakerRoutesFirst(
              ranked,
              makerRoutesBestFirst(
                models.map((model) => {
                  const best = rowRouteFor(model);
                  return best
                    ? { routes: [best, ...model.routes.filter((route) => route !== best)] }
                    : model;
                }),
              ).map((route) => providerModelKey(route.source.instanceId, route.source.slug)),
              (item) => providerModelKey(item.instanceId, item.slug),
            );
      return rows;
    }
    if (selectedInstanceId === "favorites") {
      const sorted = sortProviderModelItems(
        flatModels.filter((item) =>
          resolvedFavoritesSet.has(providerModelKey(item.instanceId, item.slug)),
        ),
        {
          favoriteModelKeys: resolvedFavoritesSet,
          favoriteOrder,
          instanceOrder,
        },
      );
      const seenGroups = new Set<string>();
      return sorted.filter((item) => {
        const refKey = routeRefKey(item);
        const hit = routeIndex.get(refKey);
        const planCount = hit ? (planGroupsByKey.get(hit.planGroupKey)?.length ?? 1) : 1;
        const key =
          hit && hasVibeRoutes(hit.model)
            ? hit.model.key
            : hit && planCount >= 2
              ? hit.planGroupKey
              : refKey;
        if (seenGroups.has(key)) return false;
        seenGroups.add(key);
        return true;
      });
    }
    return makerModels;
  }, [
    accountRef,
    favoriteOrder,
    flatModels,
    instanceOrder,
    isFavoriteItem,
    isSearching,
    makerGroups,
    makerModels,
    planGroupsByKey,
    rankingQuery,
    resolvedFavoritesSet,
    routeIndex,
    rowRouteFor,
    selectedInstanceId,
  ]);

  const legacySection = useMemo(() => {
    if (isSearching || selectedMakerId === null) {
      return null;
    }
    const currentModels = filteredModels.filter((model) => !model.isLegacy);
    const legacyModels = filteredModels.filter((model) => model.isLegacy);
    if (legacyModels.length === 0) {
      return null;
    }
    return {
      key: modelPickerLegacySectionKey(selectedMakerId),
      currentModels,
      legacyModels,
      isExpanded: expandedLegacyMakers.has(selectedMakerId),
    };
  }, [expandedLegacyMakers, filteredModels, isSearching, selectedMakerId]);

  const visibleModels = useMemo(() => {
    if (!legacySection) {
      return filteredModels;
    }
    return [
      ...legacySection.currentModels,
      ...(legacySection.isExpanded ? legacySection.legacyModels : []),
    ];
  }, [filteredModels, legacySection]);

  // Harnesses behind this maker's models that need setup; favorites shows any when it's empty.
  const providerSetupEntries =
    !isSearching && props.onOpenProviderSetup
      ? instanceEntries.filter(
          (entry) =>
            matchesLockedProvider(entry) &&
            shouldOfferModelPickerSetup(
              entry,
              modelOptionsByInstance.get(entry.instanceId) ?? [],
            ) &&
            (selectedMakerId !== null
              ? makerGroups
                  .find((group) => group.maker.id === selectedMakerId)
                  ?.models.some((model) =>
                    model.routes.some((route) => route.source.instanceId === entry.instanceId),
                  ) === true
              : selectedInstanceId === "favorites" && filteredModels.length === 0),
        )
      : [];

  // Models the manifest announces that a harness's installed CLI is too old to run. A search
  // spans every harness; a maker's list names only that maker's.
  const updateRequiredNotices = (
    isSearching || selectedMakerId !== null ? instanceEntries.filter(matchesLockedProvider) : []
  ).flatMap((entry) => {
    const models = isSearching
      ? entry.snapshot.updateRequiredModels
      : entry.snapshot.updateRequiredModels?.filter(
          (model) =>
            modelMakerForFamily(
              modelVendorFamily({
                instanceId: entry.instanceId,
                driver: entry.driverKind,
                instanceName: entry.displayName,
                slug: model.slug,
                name: model.name,
              }),
            ).id === selectedMakerId,
        );
    const notice = formatProviderUpdateRequiredNotice(
      { driver: entry.snapshot.driver, updateRequiredModels: models ?? [] },
      searchQuery,
    );
    return notice ? [{ instanceId: entry.instanceId, notice }] : [];
  });

  // The selected model's harness: its latest run failed. The models still list, with the reason.
  const healthNotice =
    !isSearching &&
    !autoSelected &&
    activeEntry !== undefined &&
    selectedMakerId !== null &&
    activeMakerModel?.makerId === selectedMakerId
      ? providerHealthNotice(activeEntry.snapshot, openedAt, activeModelSlug)
      : null;

  const toggleLegacySection = useCallback((makerId: string) => {
    setExpandedLegacyMakers((expanded) => {
      const next = new Set(expanded);
      if (next.has(makerId)) {
        next.delete(makerId);
      } else {
        next.add(makerId);
      }
      return next;
    });
  }, []);

  const rememberRoute = useCallback(
    (ref: ModelRouteRef) => {
      const hit = routeIndex.get(routeRefKey(ref));
      if (!hit) return;
      saveModelRoute(
        hit.model,
        ref,
        (route) => routeDisabledReason(route) === null,
        // With balancing on, an account picked over the other is for this chat only.
        props.balanceAccounts === true ? sameAccountPool(accountProviders) : undefined,
      );
      setRouteMemory(readModelRouteMemory());
    },
    [accountProviders, props.balanceAccounts, routeDisabledReason, routeIndex],
  );

  const handleModelSelect = useCallback(
    (modelSlug: string, instanceId: ProviderInstanceId, additive = false, accountPick = false) => {
      if (getModelDisabledReason?.(instanceId, modelSlug)) {
        return;
      }
      const options = modelOptionsByInstance.get(instanceId);
      if (!options) {
        return;
      }
      const entry = entryByInstanceId.get(instanceId);
      if (!entry || !isProviderInstancePickerReady(entry)) {
        return;
      }
      // `resolveSelectableModel` uses the driver kind for normalization
      // (slug casing etc.). Custom instances share their driver's
      // normalization rules, so pass the driver kind here.
      const resolvedModel = resolveSelectableModel(entry.driverKind, modelSlug, options);
      if (
        resolvedModel &&
        !options.some((option) => option.slug === resolvedModel && option.isUnavailable)
      ) {
        if (additive && onToggleModel) {
          onToggleModel(instanceId, resolvedModel);
        } else {
          rememberRoute({ instanceId, slug: resolvedModel });
          onInstanceModelChange(instanceId, resolvedModel, undefined, accountPick);
        }
      }
    },
    [
      entryByInstanceId,
      getModelDisabledReason,
      modelOptionsByInstance,
      onInstanceModelChange,
      onToggleModel,
      rememberRoute,
    ],
  );

  /** Picks a route; the active route keeps its current effort. */
  const selectRoute = useCallback(
    (
      model: MakerModel<PickerRouteSource>,
      route: ModelRoute<PickerRouteSource>,
      accountPick = false,
    ) => {
      const instanceId = route.source.instanceId;
      if (modelRouteHasSlug(route, activeRef)) {
        handleModelSelect(activeModelSlug, instanceId, false, accountPick);
        return;
      }
      const remembered = routeMemory[model.key];
      handleModelSelect(
        remembered && modelRouteHasSlug(route, remembered) ? remembered.slug : route.source.slug,
        instanceId,
        false,
        accountPick,
      );
    },
    [activeModelSlug, activeRef, handleModelSelect, routeMemory],
  );

  /** A row's key, picked by click, Enter or shortcut. */
  const pickModelKey = useCallback(
    (modelKey: string, additive = false) => {
      if (modelKey === MODEL_PICKER_AUTO_KEY) {
        onSelectAuto?.();
        return;
      }
      const model = parseModelPickerModelKey(modelKeyOfRow(modelKey));
      if (!model) return;
      const hit = routeIndex.get(routeRefKey(model));
      if (!additive && hit && hit.route.source.slug === model.slug) {
        selectRoute(hit.model, hit.route);
        return;
      }
      handleModelSelect(model.slug, model.instanceId, additive);
    },
    [handleModelSelect, onSelectAuto, routeIndex, selectRoute],
  );

  const modelJumpCommandByKey = useMemo(() => {
    const mapping = new Map<
      string,
      NonNullable<ReturnType<typeof modelPickerJumpCommandForIndex>>
    >();
    let selectableModelIndex = 0;
    for (const model of visibleModels) {
      if (model.disabledReason || getModelDisabledReason?.(model.instanceId, model.slug)) {
        continue;
      }
      const jumpCommand = modelPickerJumpCommandForIndex(selectableModelIndex);
      if (!jumpCommand) {
        return mapping;
      }
      mapping.set(modelPickerModelKey(model.instanceId, model.slug), jumpCommand);
      selectableModelIndex += 1;
    }
    return mapping;
  }, [getModelDisabledReason, visibleModels]);
  const modelJumpModelKeys = useMemo(
    () => [...modelJumpCommandByKey.keys()],
    [modelJumpCommandByKey],
  );
  const offeredKeys = useMemo(
    () =>
      offeredModels.map((model) =>
        modelPickerOfferKey(modelPickerModelKey(model.instanceId, model.slug)),
      ),
    [offeredModels],
  );
  const allItemKeys = useMemo(
    (): string[] => [
      ...new Set([
        ...offeredKeys,
        ...(onSelectAuto ? [MODEL_PICKER_AUTO_KEY] : []),
        ...routeSources.map((source) => modelPickerModelKey(source.instanceId, source.slug)),
        ...makerGroups.map((group) => modelPickerLegacySectionKey(group.maker.id)),
      ]),
    ],
    [makerGroups, offeredKeys, onSelectAuto, routeSources],
  );
  // Skydive is OpenAI's Mac app, not a model: it sits last in OpenAI's list (or answers a
  // search for it) and opens the app on the Mac without touching the chat's model.
  const skydive = useMacApp("skydive");
  const skydiveQuery = searchQuery.trim().toLowerCase();
  const showSkydive =
    skydive.status !== null &&
    (isSearching
      ? skydiveQuery.length >= 2 && "skydive".startsWith(skydiveQuery)
      : selectedMakerId === "openai");
  const autoStarred = favoritesSet.has(routeRefKey(AUTO_MODEL_FAVORITE));
  const showAuto =
    onSelectAuto !== undefined &&
    (isSearching || props.autoOpensChat !== true) &&
    autoModelListed({
      search: searchQuery,
      inFavorites: selectedInstanceId === "favorites",
      starred: autoStarred,
    });
  const filteredItemKeys = useMemo((): string[] => {
    const modelKeys = visibleModels.map((model) =>
      modelPickerModelKey(model.instanceId, model.slug),
    );
    if (legacySection) {
      modelKeys.splice(legacySection.currentModels.length, 0, legacySection.key);
    }
    if (showSkydive) modelKeys.push(modelPickerMacAppKey("skydive"));
    if (showAuto) modelKeys.unshift(MODEL_PICKER_AUTO_KEY);
    return [...offeredKeys, ...modelKeys];
  }, [legacySection, offeredKeys, showAuto, showSkydive, visibleModels]);
  // Favorites can be dragged into the order their shortcuts follow.
  const canReorderFavorites =
    selectedInstanceId === "favorites" &&
    !isSearching &&
    props.environmentId !== null &&
    visibleModels.length > 1;
  const reorderableModelKeys = useMemo(
    () =>
      canReorderFavorites
        ? visibleModels
            .filter((model) => localFavoriteByTarget.has(routeRefKey(model)))
            .map((model) => modelPickerModelKey(model.instanceId, model.slug))
        : [],
    [canReorderFavorites, localFavoriteByTarget, visibleModels],
  );
  const reorderableModelKeySet = useMemo(
    () => new Set(reorderableModelKeys.length > 1 ? reorderableModelKeys : []),
    [reorderableModelKeys],
  );
  const moveFavorite = useCallback(
    (fromModelKey: string, toModelKey: string) => {
      const from = parseModelPickerModelKey(fromModelKey);
      const to = parseModelPickerModelKey(toModelKey);
      if (!from || !to) return;
      const storedFrom = localFavoriteByTarget.get(routeRefKey(from));
      const storedTo = localFavoriteByTarget.get(routeRefKey(to));
      if (!storedFrom || !storedTo) return;
      const shown = visibleModels.flatMap((model) => {
        const ref = localFavoriteByTarget.get(routeRefKey(model));
        return ref ? [{ provider: ref.instanceId as ProviderInstanceId, model: ref.slug }] : [];
      });
      const order = moveFavoriteModel(
        orderedFavorites,
        new Set(shown.map((ref) => providerModelKey(ref.provider, ref.model))),
        providerModelKey(storedFrom.instanceId as ProviderInstanceId, storedFrom.slug),
        providerModelKey(storedTo.instanceId as ProviderInstanceId, storedTo.slug),
      );
      if (!order) return;
      setPendingFavoriteOrder((pending) => favoriteMoveStarted(pending, favorites, order));
      const peer = favoriteMovePeer(
        props.environmentId,
        readPrimaryEnvironmentId(),
        null,
        orderedFavorites,
        appAtomRegistry.get(environmentServerConfigsAtom),
      );
      const patch = {
        moveModelFavorite: {
          from: { provider: storedFrom.instanceId as ProviderInstanceId, model: storedFrom.slug },
          to: { provider: storedTo.instanceId as ProviderInstanceId, model: storedTo.slug },
          shown,
        },
      };
      void saveModelPreferences(patch).then((result) => {
        const saved = result && AsyncResult.isSuccess(result) ? result.value : null;
        setPendingFavoriteOrder((pending) =>
          favoriteMoveAnswered(pending, savedFavoritesRef.current, saved && saved.favorites),
        );
        if (
          saved &&
          peer &&
          appAtomRegistry.get(environmentPresentations.presentationsAtom).get(peer)?.connection
            .phase === "connected" &&
          readEnvironmentScope(peer, AuthSettingsWriteScope)
        ) {
          void saveFavorites({ environmentId: peer, input: { patch } });
        }
      });
    },
    [
      favorites,
      localFavoriteByTarget,
      orderedFavorites,
      saveModelPreferences,
      saveFavorites,
      props.environmentId,
      visibleModels,
    ],
  );
  const favoriteDragSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleFavoriteDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (over && active.id !== over.id) moveFavorite(String(active.id), String(over.id));
    },
    [moveFavorite],
  );
  /** A model row stars its picked route; unstarring clears the identities shown by the row. */
  const toggleItemFavorite = async (
    item: ModelRouteRef & Pick<ModelPickerItem, "favoriteRefs">,
  ) => {
    const environmentId = props.environmentId;
    if (environmentId === null || !serverSettings) return;
    if (serverSettings.favorites === null || serverSettings.providerModelPreferences === null) {
      try {
        await ensureClientSettingsHydrated();
      } catch {
        toastManager.add({ type: "error", title: "Could not load saved model preferences" });
        return;
      }
    }
    const starred = item.favoriteRefs.filter((ref) => favoritesSet.has(routeRefKey(ref)));
    const refs = starred.length > 0 ? starred : [item];
    const results = await Promise.all(
      refs.map(async (ref) => {
        const instanceId = ref.instanceId as ProviderInstanceId;
        const providerDriver =
          entryByInstanceId.get(instanceId)?.driverKind ??
          serverSettings.providerInstances[instanceId]?.driver ??
          instanceId;
        const key = favoriteIdentity(providerDriver, ref.slug, instanceId);
        return setModelFavorite(appAtomRegistry, {
          key,
          ref: { provider: instanceId, model: ref.slug },
          favorite: starred.length === 0,
          configsAtom: favoriteConfigsAtom(environmentId),
          save: async (favorite) => {
            const currentConfigs = appAtomRegistry.get(favoriteConfigsAtom(environmentId));
            const currentConnected = new Set(
              [...appAtomRegistry.get(environmentPresentations.presentationsAtom)]
                .filter(([, environment]) => environment.connection.phase === "connected")
                .map(([id]) => id),
            );
            const patches = planModelFavoriteToggle({
              option: { providerDriver, selection: { instanceId, model: ref.slug } },
              configs: currentConfigs,
              pickerEnvironmentId: environmentId,
              connectedEnvironmentIds: currentConnected,
              legacyFavorites: getClientSettings().favorites,
              favorite,
            });
            const results = await Promise.all(
              [...patches].map(async ([id, patch]) => {
                const prepared =
                  id === environmentId
                    ? await prepareModelPreferencesPatch(
                        currentConfigs.get(id)?.settings ?? serverSettings,
                        patch.setModelFavorites
                          ? { setModelFavorites: patch.setModelFavorites }
                          : {},
                      )
                    : patch;
                return saveFavorites({ environmentId: id, input: { patch: prepared } });
              }),
            );
            return results.every(AsyncResult.isSuccess);
          },
        });
      }),
    );
    if (results.includes(false)) {
      toastManager.add({ type: "error", title: "Could not save this favorite" });
    }
  };
  const filteredModelByKey = useMemo(
    (): ReadonlyMap<string, ModelPickerItem> =>
      new Map([
        ...visibleModels.map(
          (model) => [modelPickerModelKey(model.instanceId, model.slug), model] as const,
        ),
        ...offeredModels.map((model, index) => [offeredKeys[index]!, model] as const),
      ]),
    [offeredKeys, offeredModels, visibleModels],
  );
  /** What a click or Enter on a row does. */
  const runRow = (rowKey: string, additive: boolean) => {
    const legacyMakerId = parseModelPickerLegacySectionKey(rowKey);
    if (legacyMakerId) {
      toggleLegacySection(legacyMakerId);
      return;
    }
    if (parseModelPickerMacAppKey(rowKey)) {
      skydive.open();
      props.onRequestClose?.();
      return;
    }
    // The keyboard reaches rows that a click cannot.
    if (filteredModelByKey.get(rowKey)?.disabledReason) return;
    pickModelKey(rowKey, additive);
  };
  const [modelListContentSize, setModelListContentSize] = useState(
    () => filteredItemKeys.length * MODEL_LIST_ESTIMATED_ITEM_SIZE,
  );
  const [searchHeight, setSearchHeight] = useState(0);
  // Listen from when the list mounts, starting from an estimate of its rows.
  useLayoutEffect(() => {
    const state = modelListRef.current?.getState();
    if (state === undefined) return;
    setModelListContentSize(
      state.contentLength > 0
        ? state.contentLength
        : filteredItemKeys.length * MODEL_LIST_ESTIMATED_ITEM_SIZE,
    );
    return state.listen("totalSize", setModelListContentSize);
    // Row changes arrive through the listener.
  }, []);
  // Fit the list to its rows plus the combobox list `py-1` and LegendList `py-1.5`.
  const modelListHeight =
    filteredItemKeys.length === 0 ? 0 : `calc(${modelListContentSize}px + var(--spacing) * 5)`;
  // Other rows start at their top: the list keeps its place, and the first match, which Enter
  // picks, would be out of sight.
  const listedRows = isSearching ? `search:${searchQuery.trim()}` : selectedInstanceId;
  useLayoutEffect(() => {
    void modelListRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [listedRows]);
  const updateModelListScrollFades = useCallback(() => {
    const scrollElement = modelListRef.current?.getScrollableNode();
    if (!(scrollElement instanceof HTMLElement)) {
      return;
    }
    const maxScrollOffset = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight);
    setShowTopScrollFade(scrollElement.scrollTop > 1);
    setShowBottomScrollFade(maxScrollOffset - scrollElement.scrollTop > 1);
  }, []);
  const modelJumpShortcutContext = useMemo(
    () =>
      ({
        terminalFocus: false,
        terminalOpen: props.terminalOpen,
        modelPickerOpen: true,
      }) as const,
    [props.terminalOpen],
  );
  const modelJumpLabelByKey = useMemo((): ReadonlyMap<string, string> => {
    if (modelJumpCommandByKey.size === 0) {
      return EMPTY_MODEL_JUMP_LABELS;
    }
    const shortcutLabelOptions = {
      platform: navigator.platform,
      context: modelJumpShortcutContext,
    };
    const mapping = new Map<string, string>();
    for (const [modelKey, command] of modelJumpCommandByKey) {
      const label = shortcutLabelForCommand(keybindings, command, shortcutLabelOptions);
      if (label) {
        mapping.set(modelKey, label);
      }
    }
    return mapping.size > 0 ? mapping : EMPTY_MODEL_JUMP_LABELS;
  }, [keybindings, modelJumpCommandByKey, modelJumpShortcutContext]);
  // The user's Implementation tiers (Settings > Model family rankings) beside each model.
  const rankingTierOf = useMemo(
    () =>
      modelRankingTierLookup(
        serverSettings?.modelRankings ?? [],
        serverSettings?.providerInstances ?? {},
        instanceEntries.map((entry) => entry.snapshot),
        "implementation",
      ),
    [instanceEntries, serverSettings?.modelRankings, serverSettings?.providerInstances],
  );
  const activeMakerModelKey = activeMakerModel?.key ?? null;
  const modelListExtraData = useMemo(
    () => ({
      // One key can show as a model row or a route row; redraw when the rows change.
      filteredModelByKey,
      favoritesSet,
      modelJumpLabelByKey,
      activeModelKey,
      activeMakerModelKey,
      selectedModelKeySet,
      rankingTierOf,
    }),
    [
      filteredModelByKey,
      favoritesSet,
      modelJumpLabelByKey,
      activeModelKey,
      activeMakerModelKey,
      selectedModelKeySet,
      rankingTierOf,
    ],
  );

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen()) {
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest("[data-model-manager]") !== null
      ) {
        return;
      }

      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: modelJumpShortcutContext,
      });
      if (command === "modelPicker.previousProvider" || command === "modelPicker.nextProvider") {
        event.preventDefault();
        event.stopPropagation();
        const next = adjacentModelPickerProvider({
          rails: railOrder,
          selected: selectedInstanceId,
          direction: command === "modelPicker.nextProvider" ? 1 : -1,
        });
        setSearchQuery("");
        handleSelectInstance(next);
        return;
      }
      const jumpIndex = modelPickerJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      const targetModelKey = modelJumpModelKeys[jumpIndex];
      if (targetModelKey) pickModelKey(targetModelKey);
    };

    window.addEventListener("keydown", onWindowKeyDown, true);

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [
    handleSelectInstance,
    keybindings,
    modelJumpModelKeys,
    modelJumpShortcutContext,
    pickModelKey,
    railOrder,
    selectedInstanceId,
  ]);

  useLayoutEffect(() => {
    setShowTopScrollFade(false);
    setShowBottomScrollFade(filteredItemKeys.length > 5);
    let nestedFrame = 0;
    const frame = window.requestAnimationFrame(() => {
      updateModelListScrollFades();
      nestedFrame = window.requestAnimationFrame(updateModelListScrollFades);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(nestedFrame);
    };
  }, [filteredItemKeys, updateModelListScrollFades]);

  // The side column: where the selected model runs, then its effort. Comparing several models
  // has no single selection to describe, and Auto has none yet.
  const comparing = props.selectedModels !== undefined || autoSelected;
  const activeRoute =
    activeMakerModel?.routes.find((route) => modelRouteHasSlug(route, activeRef)) ?? null;
  const showRunsIn = !comparing && activeMakerModel !== null && activeMakerModel.routes.length > 1;
  const sideReasoning: ReactNode = comparing ? null : (props.reasoningColumn ?? null);
  const accounts = useMemo(() => {
    if (!showRunsIn || activeMakerModel === null || props.accountSession === undefined) return null;
    return rankAccountRoutes(
      activeMakerModel.routes,
      accountProviders,
      activeRoute
        ? {
            instanceId: activeRoute.source.instanceId,
            model: activeRoute.source.slug,
            options: props.activeModelOptions,
          }
        : null,
      openedAt,
      (route) => routeDisabledReason(route) === null,
    );
  }, [
    accountProviders,
    activeMakerModel,
    activeRoute,
    props.activeModelOptions,
    openedAt,
    props.accountSession,
    routeDisabledReason,
    showRunsIn,
  ]);
  const runsInRoutes = useMemo((): ReadonlyArray<ModelPickerRunsInRoute> => {
    if (!showRunsIn || activeMakerModel === null) return [];
    // The user's accounts: the one with the most room first, as new chats prefer them.
    return (accounts?.routes ?? activeMakerModel.routes).map((route) => {
      const source =
        route.sources.find(
          (candidate) =>
            candidate.instanceId === activeRef.instanceId && candidate.slug === activeRef.slug,
        ) ?? route.source;
      const { entry } = source;
      const health = providerHealthNotice(entry.snapshot, openedAt, route.source.slug);
      return {
        key: route.key,
        label: accountName(entry.instanceId, route.label, entry.driverKind),
        wrapLabel: hasVibeRoutes(activeMakerModel),
        driverKind: entry.driverKind,
        displayName: accountName(entry.instanceId, entry.displayName, entry.driverKind),
        acpRegistryAgentId: entry.acpRegistryAgentId,
        acpRegistryIconUrl: entry.acpRegistryIconUrl,
        selected: route === activeRoute,
        // A plan outside the pool (Google AI beside Claude Code) still says what it has left.
        room: accountRoomLabel(
          accounts?.byRoute.get(route.key) ??
            routeStanding(accountProviders, route.source.instanceId, route.source.slug, openedAt),
          openedAt,
        ),
        disabledReason: routeDisabledReason(route),
        canOpenSetup:
          props.onOpenProviderSetup !== undefined &&
          route.source.unavailableReason !== null &&
          selectableUnavailableInstanceIds.has(route.source.instanceId),
        health: health
          ? {
              kind: health.kind,
              title: health.outOfCredit ? health.message : health.title,
              outOfCredit: health.outOfCredit,
            }
          : null,
      };
    });
  }, [
    accountName,
    accountProviders,
    accounts,
    activeMakerModel,
    activeRef,
    activeRoute,
    openedAt,
    props.onOpenProviderSetup,
    routeDisabledReason,
    selectableUnavailableInstanceIds,
    showRunsIn,
  ]);
  const showSideColumn = showRunsIn || sideReasoning !== null;
  const emptyState = (
    <ListState
      size="compact"
      align="center"
      {...modelPickerEmptyState(
        isSearching,
        selectedInstanceId === "favorites" &&
          allRouteSources.some((source) => source.unavailableReason === null),
        searchedModel !== null && modelManagerHarnessEntries.length > 0,
      )}
    />
  );

  return (
    <TooltipProvider delay={0}>
      <div className={cn(showSideColumn && "flex max-sm:flex-col")}>
        <div
          ref={pickerContentRef}
          className="relative flex min-h-44 max-h-86.5 w-screen max-w-90 flex-row overflow-hidden"
          // Hold the height from when the search started; results scroll instead of resizing.
          style={isSearching ? { height: searchHeight } : undefined}
          data-model-picker-content="true"
        >
          {/* Sidebar */}
          {showSidebar && (
            <ModelPickerSidebar
              selectedInstanceId={selectedInstanceId}
              onSelectInstance={handleSelectInstance}
              onFocusSearch={focusSearchInput}
              makers={makers}
              showFavorites
            />
          )}
          {/* Main content area */}
          <>
            <Combobox<string, boolean>
              inline
              items={allItemKeys}
              filteredItems={filteredItemKeys}
              // Without it the combobox takes the chosen model as typed text, ignores
              // filteredItems, and highlights a different row than the one it shows.
              inputValue={searchQuery}
              filter={null}
              autoHighlight
              open
              virtualized
              multiple={onToggleModel !== undefined}
              value={onToggleModel ? [...selectedModelKeySet] : activeModelKey}
              onItemHighlighted={(modelKey, eventDetails) => {
                highlightedModelKeyRef.current = typeof modelKey === "string" ? modelKey : null;
                if (eventDetails.reason === "keyboard" && eventDetails.index >= 0) {
                  void modelListRef.current?.scrollIndexIntoView?.({
                    index: eventDetails.index,
                    animated: false,
                  });
                }
              }}
              onValueChange={(value, details) => {
                // The picker can stay open for effort or for a second model.
                if (details.event instanceof MouseEvent && details.event.detail > 1) return;
                const modelKey = Array.isArray(value)
                  ? (value.find((key) => !selectedModelKeySet.has(key)) ??
                    [...selectedModelKeySet].find((key) => !value.includes(key)))
                  : value;
                if (typeof modelKey !== "string") {
                  return;
                }
                runRow(modelKey, "shiftKey" in details.event && details.event.shiftKey === true);
              }}
            >
              <div
                className={cn(
                  "flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40",
                  showSidebar && "border-l border-border/70",
                )}
              >
                <ComboboxSearchInput
                  ref={searchInputRef}
                  placeholder="Search models…"
                  trailing={
                    props.environmentId !== null ? (
                      <span className="flex items-center gap-0.5">
                        {modelManagerHarnessEntries.length > 0 ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <button
                                  type="button"
                                  aria-label="Add or remove models"
                                  aria-pressed={modelManagerOpen}
                                  className="inline-flex size-6.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:text-foreground"
                                  // Keeps focus in the search field until the form takes it.
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => setModelManagerOpen((value) => !value)}
                                >
                                  <PlusIcon className="size-3.5" />
                                </button>
                              }
                            />
                            <TooltipPopup side="top">Add or remove models</TooltipPopup>
                          </Tooltip>
                        ) : null}
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label={
                                  refreshingModels ? "Refreshing models" : "Refresh models"
                                }
                                aria-busy={refreshingModels}
                                disabled={refreshingModels}
                                className="inline-flex size-6.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
                                // Keeps focus, and so keyboard navigation, in the search field.
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={refreshModels}
                              >
                                <RefreshIcon refreshing={refreshingModels} size="sm" />
                              </button>
                            }
                          />
                          <TooltipPopup side="top">
                            {refreshingModels ? "Checking for new models…" : "Check for new models"}
                          </TooltipPopup>
                        </Tooltip>
                      </span>
                    ) : undefined
                  }
                  value={searchQuery}
                  onChange={(e) => {
                    if (!isSearching) setSearchHeight(pickerContentRef.current?.offsetHeight ?? 0);
                    setSearchQuery(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (
                      showSidebar &&
                      !e.altKey &&
                      !e.ctrlKey &&
                      !e.metaKey &&
                      ((e.key === "ArrowLeft" && !e.shiftKey && searchQuery.length === 0) ||
                        (e.key === "Tab" && e.shiftKey))
                    ) {
                      const sidebar = e.currentTarget
                        .closest("[data-model-picker-content]")
                        ?.querySelector("[data-model-picker-sidebar]");
                      const button =
                        sidebar?.querySelector<HTMLButtonElement>(
                          'button[aria-pressed="true"]:not(:disabled)',
                        ) ?? sidebar?.querySelector<HTMLButtonElement>("button:not(:disabled)");
                      if (button) {
                        e.preventDefault();
                        e.stopPropagation();
                        button.focus();
                        return;
                      }
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      props.onRequestClose?.();
                      return;
                    }
                    if (e.key === "Enter") {
                      // An Enter that confirms an IME conversion is part of the typing.
                      const confirmsText = e.nativeEvent.isComposing || e.keyCode === 229;
                      const rowKey = highlightedModelKeyRef.current;
                      if (confirmsText || rowKey) {
                        (
                          e as typeof e & { preventBaseUIHandler?: () => void }
                        ).preventBaseUIHandler?.();
                        e.stopPropagation();
                      }
                      if (!confirmsText && rowKey) {
                        e.preventDefault();
                        if (!e.repeat) runRow(rowKey, e.shiftKey);
                      }
                    }
                    e.stopPropagation();
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                />

                {autoMenu !== null && !isSearching ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <p
                          className="flex shrink-0 items-start gap-1.5 pt-2 pr-3 pb-0.5 pl-5 text-xs leading-snug text-muted-foreground"
                          data-model-picker-auto={autoMenu.grown ? "grown" : "picked"}
                        />
                      }
                    >
                      {autoMenu.grown ? (
                        <span
                          aria-hidden
                          className="mt-[5px] size-1.5 shrink-0 rounded-full bg-primary"
                        />
                      ) : null}
                      <span className="min-w-0">{autoMenu.line}</span>
                    </TooltipTrigger>
                    {autoMenu.reason === null ? null : (
                      <TooltipPopup side="top">{autoMenu.reason}</TooltipPopup>
                    )}
                  </Tooltip>
                ) : null}
                {/* Model list */}
                <div
                  className="relative min-h-0 overflow-hidden pr-px"
                  style={{ height: modelListHeight }}
                >
                  <ComboboxListVirtualized>
                    <DndContext
                      sensors={favoriteDragSensors}
                      collisionDetection={closestCenter}
                      modifiers={FAVORITE_DRAG_MODIFIERS}
                      accessibility={reorderAccessibility(
                        reorderableModelKeys,
                        (modelKey) => filteredModelByKey.get(modelKey)?.name,
                      )}
                      onDragEnd={handleFavoriteDragEnd}
                    >
                      <SortableContext
                        items={reorderableModelKeys}
                        strategy={verticalListSortingStrategy}
                      >
                        <LegendList<string>
                          ref={modelListRef}
                          data={filteredItemKeys}
                          extraData={modelListExtraData}
                          keyExtractor={(modelKey) => modelKey}
                          renderItem={({ item: modelKey, index }) => {
                            if (modelKey === MODEL_PICKER_AUTO_KEY) {
                              return (
                                <ComboboxItem
                                  hideIndicator
                                  index={index}
                                  value={modelKey}
                                  className="group w-full cursor-pointer"
                                >
                                  <div className="min-w-0 flex-1 text-left">
                                    <div className="text-xs font-medium leading-snug">
                                      {AUTO_MODEL_LABEL}
                                    </div>
                                    <div className="mt-1 flex items-center gap-1.5 text-muted-foreground">
                                      <RouteIcon className="size-3 shrink-0" aria-hidden />
                                      <span className="truncate text-xs font-normal leading-snug">
                                        {props.autoOpensChat
                                          ? AUTO_MODEL_NEW_CHAT_DESCRIPTION
                                          : AUTO_MODEL_DESCRIPTION}
                                      </span>
                                    </div>
                                  </div>
                                  <ModelFavoriteButton
                                    isFavorite={autoStarred}
                                    onToggle={() =>
                                      void toggleItemFavorite({
                                        ...AUTO_MODEL_FAVORITE,
                                        favoriteRefs: [AUTO_MODEL_FAVORITE],
                                      })
                                    }
                                  />
                                </ComboboxItem>
                              );
                            }
                            if (legacySection?.key === modelKey) {
                              return (
                                <div
                                  className={cn(index > 0 && "mt-1 border-t border-border/60 pt-1")}
                                >
                                  <ComboboxItem
                                    hideIndicator
                                    index={index}
                                    value={modelKey}
                                    aria-expanded={legacySection.isExpanded}
                                    className="group w-full cursor-pointer"
                                  >
                                    <div className="min-w-0 flex-1 text-left">
                                      <div className="text-xs font-medium leading-snug">
                                        Legacy models
                                      </div>
                                      <div className="mt-1 text-xs font-normal leading-snug text-muted-foreground">
                                        {legacySection.legacyModels.length}{" "}
                                        {legacySection.legacyModels.length === 1
                                          ? "model"
                                          : "models"}
                                      </div>
                                    </div>
                                    <ChevronRightIcon
                                      className={cn(
                                        "size-4 transition-transform",
                                        legacySection.isExpanded && "rotate-90",
                                      )}
                                    />
                                  </ComboboxItem>
                                </div>
                              );
                            }
                            if (parseModelPickerMacAppKey(modelKey) && skydive.status) {
                              return (
                                <div
                                  className={cn(index > 0 && "mt-1 border-t border-border/60 pt-1")}
                                >
                                  <ComboboxItem
                                    hideIndicator
                                    index={index}
                                    value={modelKey}
                                    className="group w-full cursor-pointer"
                                  >
                                    <div className="min-w-0 flex-1 text-left">
                                      <div className="text-xs font-medium leading-snug">
                                        {skydive.status.name}
                                      </div>
                                      <div className="mt-1 flex items-center gap-1.5">
                                        {skydive.status.iconDataUrl ? (
                                          <img
                                            src={skydive.status.iconDataUrl}
                                            alt=""
                                            draggable={false}
                                            className="size-3 shrink-0"
                                          />
                                        ) : null}
                                        <span className="truncate text-xs font-normal leading-snug text-muted-foreground">
                                          {skydive.status.running ? "Mac app · open" : "Mac app"}
                                        </span>
                                      </div>
                                    </div>
                                    <ArrowUpRightIcon
                                      aria-hidden
                                      className="size-3.5 text-muted-foreground/70"
                                    />
                                  </ComboboxItem>
                                </div>
                              );
                            }
                            const model = filteredModelByKey.get(modelKey);
                            if (!model) {
                              return null;
                            }
                            const disabledReason =
                              model.disabledReason ??
                              getModelDisabledReason?.(model.instanceId, model.slug) ??
                              null;
                            const health = providerHealthNotice(
                              entryByInstanceId.get(model.instanceId)?.snapshot ?? {},
                              openedAt,
                              model.slug,
                            );
                            const row = (reorderHandle?: ReactNode) => (
                              <ModelListRow
                                key={modelKey}
                                index={index}
                                itemKey={modelKey}
                                model={{ slug: model.slug, name: model.name }}
                                instanceId={model.instanceId}
                                driverKind={model.driverKind}
                                providerDisplayName={accountName(
                                  model.instanceId,
                                  model.rowLabel,
                                  model.driverKind,
                                )}
                                providerAccentColor={model.instanceAccentColor}
                                acpRegistryAgentId={model.acpRegistryAgentId}
                                acpRegistryIconUrl={model.acpRegistryIconUrl}
                                isFavorite={isFavoriteItem(model)}
                                isSelected={
                                  selectedModelKeys !== undefined
                                    ? selectedModelKeySet.has(modelKey)
                                    : modelKey === activeModelKey
                                }
                                showSelection={selectedModelKeys !== undefined}
                                showProvider
                                useTriggerLabel={false}
                                showNewBadge={model.badge === "new"}
                                showPreviewTag={model.isPreview === true}
                                rankingTier={rankingTierOf(model.instanceId, model.slug)}
                                unavailable={model.isUnavailable === true}
                                creditWarning={health?.outOfCredit ? health.message : undefined}
                                incident={
                                  entryByInstanceId.get(model.instanceId)?.snapshot.incident
                                }
                                jumpLabel={modelJumpLabelByKey.get(modelKey) ?? null}
                                disabledReason={disabledReason}
                                reorderHandle={reorderHandle}
                                onToggleFavorite={() => toggleItemFavorite(model)}
                              />
                            );
                            const listed = reorderableModelKeySet.has(modelKey) ? (
                              <SortableModelRow
                                key={modelKey}
                                id={modelKey}
                                onMoveFirst={
                                  modelKey !== reorderableModelKeys[0]
                                    ? () => moveFavorite(modelKey, reorderableModelKeys[0]!)
                                    : undefined
                                }
                              >
                                {row}
                              </SortableModelRow>
                            ) : (
                              row()
                            );
                            // The usual list starts under what Auto offers.
                            return index > 0 && index === offeredKeys.length ? (
                              <div className="mt-1 border-t border-border/60 pt-1">{listed}</div>
                            ) : (
                              listed
                            );
                          }}
                          estimatedItemSize={MODEL_LIST_ESTIMATED_ITEM_SIZE}
                          drawDistance={480}
                          recycleItems
                          contentContainerClassName="pl-2 pr-px"
                          ItemSeparatorComponent={ModelListSeparator}
                          onLayout={updateModelListScrollFades}
                          onScroll={updateModelListScrollFades}
                          className={cn(
                            "scrollbar-gutter-stable h-full overflow-x-hidden overscroll-y-contain py-1.5 [&::-webkit-scrollbar-track]:my-2",
                            getVirtualizedScrollFadeClassName({
                              top: showTopScrollFade,
                              bottom: showBottomScrollFade,
                            }),
                          )}
                        />
                      </SortableContext>
                    </DndContext>
                  </ComboboxListVirtualized>
                </div>
                {providerSetupEntries.length > 0 ? (
                  <div className="max-h-44 shrink-0 overflow-y-auto border-t border-border/70 p-2">
                    {providerSetupEntries.map((entry) => (
                      <div key={entry.instanceId} className="px-1 py-1.5 text-xs leading-snug">
                        <p className="line-clamp-3 text-muted-foreground">
                          {getProviderStatusMessage(entry.snapshot)}
                        </p>
                        <InlineButton
                          className="mt-1"
                          onClick={() => {
                            props.onRequestClose?.();
                            props.onOpenProviderSetup?.(entry.instanceId);
                          }}
                        >
                          {providerSetupEntries.length > 1
                            ? `Set up ${accountName(entry.instanceId, entry.displayName, entry.driverKind)}`
                            : "Open provider setup"}
                        </InlineButton>
                      </div>
                    ))}
                  </div>
                ) : showAuto && !isSearching && !autoStarred && filteredItemKeys.length === 1 ? (
                  // Auto alone is not a list of models: what to do about none still shows.
                  emptyState
                ) : (
                  <ComboboxEmpty className="empty:h-0">{emptyState}</ComboboxEmpty>
                )}
                {healthNotice && !healthNotice.outOfCredit ? (
                  <p
                    className="shrink-0 border-t border-border/70 px-3 py-2 text-xs leading-snug text-muted-foreground"
                    data-model-picker-health={healthNotice.kind}
                  >
                    <span
                      className={cn(
                        "font-medium",
                        healthNotice.outOfCredit || healthNotice.kind === "usage_limit"
                          ? "text-warning-foreground"
                          : "text-destructive-foreground",
                      )}
                    >
                      {healthNotice.outOfCredit ? "" : `${healthNotice.title}.`}
                    </span>{" "}
                    <span className="line-clamp-2 break-words">{healthNotice.message}</span>
                  </p>
                ) : null}
                {props.environmentId !== null ? (
                  <ModelManagerPanel
                    key={props.environmentId}
                    environmentId={props.environmentId}
                    harnesses={modelManagerHarnessEntries}
                    browsingInstanceId={
                      isSearching || selectedMakerId === null ? null : props.activeInstanceId
                    }
                    searchedModel={isSearching ? searchedModel : null}
                    open={modelManagerOpen}
                    onOpenChange={setModelManagerOpen}
                    onRequestClose={props.onRequestClose}
                  />
                ) : null}
                {updateRequiredNotices.map(({ instanceId, notice }) => (
                  <p
                    key={instanceId}
                    className="shrink-0 border-t border-border/70 px-3 py-2 text-xs leading-snug text-muted-foreground"
                  >
                    {notice}{" "}
                    <InlineButton
                      onClick={() => {
                        props.onRequestClose?.();
                        // The page opens at the program that needs the update.
                        void navigate({
                          to: "/settings/providers",
                          search: {
                            ...(props.environmentId === null
                              ? {}
                              : { environmentId: props.environmentId }),
                            instanceId,
                          },
                        });
                      }}
                    >
                      Provider settings
                    </InlineButton>
                  </p>
                ))}
              </div>
            </Combobox>
          </>
        </div>
        {showSideColumn ? (
          <div
            className={cn(
              "flex max-h-86.5 min-h-0 shrink-0 flex-col border-l border-border/70 bg-muted/40 max-sm:h-56 max-sm:w-full max-sm:border-t max-sm:border-l-0",
              // The effort slider's six stop labels (Low … Ultra) need this much room; route
              // names ("Hermes · OpenCode Go") a little more.
              showRunsIn ? "w-56" : "w-52",
            )}
            data-model-picker-side="true"
          >
            {showRunsIn && activeMakerModel ? (
              <ModelPickerRunsIn
                modelName={activeMakerModel.name}
                routes={runsInRoutes}
                note={balancesAccounts ? accounts?.newChatNote : null}
                onPick={(routeKey) => {
                  const route = activeMakerModel.routes.find(
                    (candidate) => candidate.key === routeKey,
                  );
                  // Runs in is where an account is picked by name.
                  if (route && routeDisabledReason(route) === null)
                    selectRoute(activeMakerModel, route, true);
                }}
                onOpenSetup={
                  props.onOpenProviderSetup
                    ? (routeKey) => {
                        const route = activeMakerModel.routes.find(
                          (candidate) => candidate.key === routeKey,
                        );
                        if (!route) return;
                        props.onRequestClose?.();
                        props.onOpenProviderSetup?.(route.source.instanceId);
                      }
                    : undefined
                }
              />
            ) : null}
            <ModelPickerStackedColumnContext value={showRunsIn}>
              {sideReasoning}
            </ModelPickerStackedColumnContext>
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  );
});

/** Preserve the first catalog entry for aliases sharing a slug, as Array.find does. */
export function indexModelFamilies<
  T extends { readonly slug: string; readonly family?: string | undefined },
>(models: ReadonlyArray<T>): ReadonlyMap<string, T["family"] | undefined> {
  const families = new Map<string, T["family"] | undefined>();
  for (const model of models) {
    if (!families.has(model.slug)) families.set(model.slug, model.family);
  }
  return families;
}
