import { useAtomValue } from "@effect/atom-react";
import { AUTO_MODEL_LABEL, type AutoModelMenu } from "@t3tools/client-runtime/auto-model";
import {
  composerModelName,
  modelDisplayLabel,
  retainedModelDisplay,
  effortGauge,
  type EffortDisplay,
} from "@t3tools/client-runtime/composer-model-display";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ProviderInstanceId,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderOptionSelection,
  type ModelPickerChoice,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { RouteIcon } from "lucide-react";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { Badge } from "../ui/badge";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { ModelPickerContent, resolveModelPickerSelectedModel } from "./ModelPickerContent";
import { ChatGptSharingControl } from "./ChatGptSharingControl";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { QuietTag } from "./QuietTag";
import {
  ModelEsque,
  getTriggerDisplayModelLabel,
  getTriggerDisplayModelName,
} from "./providerIconUtils";
import {
  deriveProviderInstanceEntries,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { isRuntimeModelDefaultAlias } from "../../providerModels";
import { serverEnvironment } from "../../state/server";
import {
  ComposerControl,
  ComposerControlChevron,
  type ComposerControlSize,
} from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { shortcutLabelForCommand } from "../../keybindings";

export const ProviderModelPicker = memo(function ProviderModelPicker(props: {
  environmentId: EnvironmentId | null;
  /**
   * The instance currently selected in the composer. Drives the trigger
   * icon, label and the default-highlighted combobox row.
   */
  activeInstanceId: ProviderInstanceId;
  model: string;
  selectedModels?: ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }>;
  onToggleModel?: (
    instanceId: ProviderInstanceId,
    model: string,
    options?: ReadonlyArray<ProviderOptionSelection>,
  ) => void;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  /** Instance entries rendered in the sidebar + used to resolve display name. */
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  activeProviderIconClassName?: string;
  instanceIndicatorBackground?: string;
  size?: ComposerControlSize;
  compact?: boolean;
  isComposerOwned?: boolean;
  disabled?: boolean;
  terminalOpen?: boolean;
  open?: boolean;
  popupAlign?: "start" | "end";
  triggerClassName?: string;
  /** Aggregate settings can show a neutral value without claiming one provider is selected. */
  triggerLabel?: string;
  triggerAriaLabel?: string;
  onOpenChange?: (open: boolean) => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  /** The selection's options; see `ModelPickerContent`. */
  activeModelOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
  /** The chat the pick is for and whether new chats balance accounts; see `ModelPickerContent`. */
  accountSession?: "new" | "running" | undefined;
  usedInstanceIds?: ReadonlyArray<string> | undefined;
  balanceAccounts?: boolean | undefined;
  accountPinned?: boolean | undefined;
  /**
   * The selected model's effort levels, shown beside the model list. While it shows, picking a
   * model keeps the picker open so its effort can be picked next.
   */
  reasoningColumn?: ReactNode;
  /** Offers Auto, and whether an unsent chat is on it; see `ModelPickerContent`. */
  onSelectAuto?: (() => void) | undefined;
  autoOpensChat?: boolean | undefined;
  autoSelected?: boolean | undefined;
  /** How Auto started this running chat: tags its model and heads the menu. */
  autoMenu?: AutoModelMenu | null | undefined;
  /** Whether the model still wears Auto's tag: only until the chat's second prompt. */
  autoTag?: boolean | undefined;
  /** Receives the trigger, for the suggestion the composer anchors to it. Keep it stable. */
  onAutoModelAnchor?: (anchor: HTMLButtonElement | null) => void;
  /** The effort shown after the model name on the trigger. */
  triggerEffort?: EffortDisplay | null;
  /** Keyboard shortcut commands that open this picker, such as `composer.effort`. */
  triggerShortcut?: string;
  onInstanceModelChange: (
    instanceId: ProviderInstanceId,
    model: string,
    options?: ReadonlyArray<ProviderOptionSelection>,
    accountPick?: boolean,
    effort?: ModelPickerChoice["effort"],
  ) => void;
}) {
  // Read once here: the React Compiler treats a `props` object whose member is used as a `ref`
  // as a ref itself, and then skips this component for reading any other prop during render.
  const { onAutoModelAnchor, onSelectAuto } = props;
  const composerFloatingLayerProps = useComposerMenuProps();
  const [uncontrolledIsMenuOpen, setUncontrolledIsMenuOpen] = useState(false);
  const isMenuOpen = props.open ?? uncontrolledIsMenuOpen;
  const size = props.size ?? "sm";

  // Resolve the active instance entry by exact routing key. The composer
  // resolves fallbacks before rendering this component; if the selected
  // instance disappears, do not infer a replacement from its driver kind.
  const activeEntry = useMemo(() => {
    return (
      props.instanceEntries.find((entry) => entry.instanceId === props.activeInstanceId) ?? null
    );
  }, [props.activeInstanceId, props.instanceEntries]);

  const activeInstanceId = props.activeInstanceId;
  const modelTriggerName = props.isComposerOwned ? composerModelName : getTriggerDisplayModelName;
  const selectedInstanceOptions = props.modelOptionsByInstance.get(activeInstanceId) ?? [];
  // Account-specific catalogs must keep the selected model label while unavailable.
  const selectedModel =
    resolveModelPickerSelectedModel({
      driverKind: activeEntry?.driverKind,
      model: props.model,
      options: selectedInstanceOptions,
    }) ??
    retainedModelDisplay(activeInstanceId, props.model, selectedInstanceOptions) ??
    (props.accountSession &&
    props.model &&
    !(activeEntry && isRuntimeModelDefaultAlias(activeEntry.driverKind, props.model))
      ? { slug: props.model, name: props.model, isUnavailable: true }
      : activeEntry?.driverKind === "opencode" || activeEntry?.driverKind === "antigravity"
        ? undefined
        : selectedInstanceOptions[0]);
  // Comparing names its own models, so Auto steps aside until the comparison closes.
  const autoShown =
    onSelectAuto !== undefined &&
    props.autoSelected === true &&
    props.selectedModels === undefined &&
    props.triggerLabel === undefined;
  const autoMenu =
    props.selectedModels === undefined && props.triggerLabel === undefined && !autoShown
      ? (props.autoMenu ?? null)
      : null;
  const autoTag = props.autoTag === true && autoMenu?.onPick === true;
  const triggerTitle = autoShown
    ? AUTO_MODEL_LABEL
    : selectedModel
      ? modelTriggerName(selectedModel)
      : props.model === ANTIGRAVITY_DEFAULT_MODEL
        ? "Choose model"
        : props.model || "Choose model";
  const triggerLabel =
    selectedModel && !autoShown
      ? `${props.isComposerOwned ? modelDisplayLabel(selectedModel.name) : getTriggerDisplayModelLabel(selectedModel)}${selectedModel.isUnavailable ? " (Unavailable)" : ""}`
      : triggerTitle;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryProviders = useAtomValue(
    serverEnvironment.configValueAtom(
      activeEntry?.driverKind === "claudeAgent" && primaryEnvironmentId !== props.environmentId
        ? primaryEnvironmentId
        : null,
    ),
    (config) => config?.providers,
  );
  const primaryEntries = useMemo(
    () => primaryProviders && deriveProviderInstanceEntries(primaryProviders),
    [primaryProviders],
  );
  const showInstanceBadge =
    activeEntry !== null &&
    shouldShowInstanceBadge(activeEntry, props.instanceEntries, primaryEntries);

  // Comparing models picks several at once, each at its own effort; the column is for one.
  const showReasoningColumn =
    props.reasoningColumn !== undefined &&
    props.reasoningColumn !== null &&
    props.selectedModels === undefined;
  const effort =
    props.triggerLabel === undefined && props.selectedModels === undefined && !autoShown
      ? props.triggerEffort
      : null;

  const setIsMenuOpen = (open: boolean) => {
    props.onOpenChange?.(open);
    if (props.open === undefined) {
      setUncontrolledIsMenuOpen(open);
    }
  };

  useEffect(() => {
    if (!isMenuOpen) {
      return;
    }

    const { documentElement, body } = document;
    const previousDocumentOverscrollBehavior = documentElement.style.overscrollBehavior;
    const previousBodyOverflow = body.style.overflow;
    const previousBodyPaddingRight = body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - documentElement.clientWidth;

    documentElement.style.overscrollBehavior = "contain";
    body.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }

    const shouldAllowOverlayScroll = (target: EventTarget | null) => {
      return target instanceof Element && target.closest("[data-model-picker-popup]");
    };
    const preventBackgroundWheel = (event: WheelEvent) => {
      if (shouldAllowOverlayScroll(event.target)) {
        return;
      }
      event.preventDefault();
    };
    const preventBackgroundTouchMove = (event: TouchEvent) => {
      if (shouldAllowOverlayScroll(event.target)) {
        return;
      }
      event.preventDefault();
    };

    document.addEventListener("wheel", preventBackgroundWheel, { capture: true, passive: false });
    document.addEventListener("touchmove", preventBackgroundTouchMove, {
      capture: true,
      passive: false,
    });

    return () => {
      document.removeEventListener("wheel", preventBackgroundWheel, { capture: true });
      document.removeEventListener("touchmove", preventBackgroundTouchMove, { capture: true });
      documentElement.style.overscrollBehavior = previousDocumentOverscrollBehavior;
      body.style.overflow = previousBodyOverflow;
      body.style.paddingRight = previousBodyPaddingRight;
    };
  }, [isMenuOpen]);

  const handleInstanceModelChange = (
    instanceId: ProviderInstanceId,
    model: string,
    options?: ReadonlyArray<ProviderOptionSelection>,
    accountPick?: boolean,
    effort?: ModelPickerChoice["effort"],
  ) => {
    if (props.disabled) return;
    if (props.selectedModels !== undefined && props.onToggleModel) {
      props.onToggleModel(instanceId, model, options);
      return;
    }
    // Picking the current row can just be the first step to changing its effort.
    // An empty list keeps Default even when another chat remembered options.
    const sameModel = !autoShown && instanceId === activeInstanceId && model === props.model;
    props.onInstanceModelChange(
      instanceId,
      model,
      options ?? (sameModel ? (props.activeModelOptions ?? []) : undefined),
      accountPick,
      effort,
    );
    if (!showReasoningColumn) setIsMenuOpen(false);
  };

  const shortcutLabel = props.keybindings
    ? shortcutLabelForCommand(props.keybindings, "modelPicker.toggle")
    : null;
  const selectedEntries = props.selectedModels?.map((selection) => {
    const entry = props.instanceEntries.find(
      (candidate) => candidate.instanceId === selection.instanceId,
    );
    const options = props.modelOptionsByInstance.get(selection.instanceId) ?? [];
    const model =
      resolveModelPickerSelectedModel({
        driverKind: entry?.driverKind,
        model: selection.model,
        options,
      }) ?? retainedModelDisplay(selection.instanceId, selection.model, options);
    return {
      ...selection,
      entry,
      iconModel: model ?? selection.model,
      label: model
        ? `${modelTriggerName(model)}${model.isUnavailable ? " (Unavailable)" : ""}`
        : selection.model,
    };
  });
  const multipleLabel = selectedEntries
    ? selectedEntries.length === 0
      ? "Compare: choose models"
      : `Compare: ${selectedEntries
          .slice(0, 2)
          .map((selection) => selection.label)
          .join(", ")}${selectedEntries.length > 2 ? `, ${selectedEntries.length - 2} more` : ""}`
    : undefined;
  const allModelNames = selectedEntries
    ? `Compare: ${selectedEntries.map((selection) => selection.label).join(", ") || "choose models"}`
    : undefined;
  const effortLabel = effort ? `Effort: ${effort.label}` : null;
  const triggerDetail = [effortLabel, autoTag ? "picked by Auto" : null].filter(
    (part) => part !== null,
  );
  const fullTriggerLabel = effortLabel ? `${triggerLabel} · ${effortLabel}` : triggerLabel;
  const triggerTooltipContent = shortcutLabel
    ? `${props.triggerLabel ?? allModelNames ?? fullTriggerLabel} · ${shortcutLabel}`
    : (props.triggerLabel ?? allModelNames ?? fullTriggerLabel);

  return (
    <Popover
      open={isMenuOpen}
      onOpenChange={(open) => {
        if (props.disabled) {
          setIsMenuOpen(false);
          return;
        }
        setIsMenuOpen(open);
      }}
    >
      <PopoverTrigger
        render={
          <ComposerControl
            ref={onAutoModelAnchor}
            aria-label={
              // What the model is for, and which one it is: the label replaces the words shown.
              (props.triggerAriaLabel &&
                `${props.triggerAriaLabel}: ${props.triggerLabel ?? triggerTitle}`) ??
              allModelNames ??
              (triggerDetail.length > 0 ? [triggerTitle, ...triggerDetail].join(", ") : undefined)
            }
            aria-description={autoMenu?.grown ? autoMenu.line : undefined}
            size={size}
            data-chat-provider-model-picker="true"
            data-composer-shortcut={props.triggerShortcut}
            className={cn(
              "min-w-0 shrink justify-between whitespace-nowrap",
              props.compact
                ? "max-w-42 shrink-0"
                : !props.isComposerOwned && "max-w-48 sm:max-w-56",
              props.triggerClassName,
            )}
            disabled={props.disabled}
          />
        }
      >
        <span
          className={cn("flex min-w-0 flex-1 items-center", size === "xs" ? "gap-1" : "gap-1.5")}
        >
          {selectedEntries && props.triggerLabel === undefined ? (
            <span className="flex shrink-0 items-center -space-x-1" aria-hidden="true">
              {selectedEntries
                .slice(0, 3)
                .map((selection) =>
                  selection.entry ? (
                    <ProviderInstanceIcon
                      key={`${selection.instanceId}:${selection.model}`}
                      model={selection.iconModel}
                      driverKind={selection.entry.driverKind}
                      displayName={selection.entry.displayName}
                      accentColor={selection.entry.accentColor}
                      acpRegistryAgentId={selection.entry.acpRegistryAgentId}
                      acpRegistryIconUrl={selection.entry.acpRegistryIconUrl}
                      className="size-4 rounded-full bg-(--chat-composer-glass-surface,var(--background)) ring-2 ring-(--chat-composer-glass-surface,var(--background))"
                      iconClassName="size-4"
                    />
                  ) : null,
                )}
              {selectedEntries.length > 3 ? (
                <span className="relative z-30 flex size-4 items-center justify-center rounded-full bg-(--chat-composer-glass-surface,var(--background)) text-3xs ring-2 ring-(--chat-composer-glass-surface,var(--background))">
                  +{selectedEntries.length - 3}
                </span>
              ) : null}
            </span>
          ) : autoShown ? (
            <RouteIcon className="size-4 shrink-0" aria-hidden />
          ) : activeEntry && props.triggerLabel === undefined ? (
            <ProviderInstanceIcon
              model={selectedModel ?? props.model}
              driverKind={activeEntry.driverKind}
              displayName={activeEntry.displayName}
              accentColor={activeEntry.accentColor}
              acpRegistryAgentId={activeEntry.acpRegistryAgentId}
              acpRegistryIconUrl={activeEntry.acpRegistryIconUrl}
              showBadge={showInstanceBadge}
              className="size-4"
              iconClassName={cn("size-4", props.activeProviderIconClassName)}
              indicatorBackground={props.instanceIndicatorBackground ?? "var(--contrast-input)"}
            />
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "min-w-0 flex-1 overflow-hidden truncate",
                    props.isComposerOwned && "max-w-56",
                    // The account letter hangs 4 px past its icon, right where the name starts.
                    showInstanceBadge && "ms-1",
                  )}
                  data-chat-provider-model-picker-label="true"
                />
              }
            >
              {props.triggerLabel ?? multipleLabel ?? triggerTitle}
            </TooltipTrigger>
            <TooltipPopup side="top">{triggerTooltipContent}</TooltipPopup>
          </Tooltip>
          {effort ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    aria-hidden="true"
                    className="shrink-0"
                    data-chat-provider-model-picker-effort="true"
                  />
                }
              >
                {effort.barCount === 0 ? effort.label : <EffortGaugeIcon effort={effort} />}
              </TooltipTrigger>
              <TooltipPopup side="top">{effortLabel}</TooltipPopup>
            </Tooltip>
          ) : null}
          {autoTag ? (
            <Tooltip>
              <TooltipTrigger render={<QuietTag aria-hidden="true" data-auto-model-tag="true" />}>
                {AUTO_MODEL_LABEL}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {autoMenu.reason === null ? autoMenu.line : `${autoMenu.line}. ${autoMenu.reason}.`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {selectedModel?.isUnavailable &&
          !autoShown &&
          !selectedEntries &&
          props.triggerLabel === undefined ? (
            <Badge variant="outline" size="sm">
              Unavailable
            </Badge>
          ) : null}
        </span>
        <span aria-hidden="true" className="flex items-center">
          <ComposerControlChevron size={size} />
        </span>
        {autoMenu?.grown ? (
          <span
            aria-hidden="true"
            data-auto-model-grown="true"
            className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        aria-label={props.selectedModels !== undefined ? "Compare models" : "Choose a model"}
        data-model-picker-popup
        {...(props.isComposerOwned ? composerFloatingLayerProps : {})}
        align={props.popupAlign ?? "start"}
        // In the composer the popup opens above it and slides over it when that space is short,
        // so a short window gets its full height (Floating UI sizes to the viewport) instead of a sliver.
        {...(props.isComposerOwned
          ? { side: "top" as const, collisionAvoidance: { side: "shift", align: "shift" } as const }
          : { collisionAvoidance: { align: "shift", fallbackAxisSide: "none" } as const })}
        className="before:hidden"
        padding="none"
      >
        {props.selectedModels !== undefined ? (
          <div className="border-b px-3 py-2 text-xs">
            <p className="font-medium">Compare models</p>
            <p className="text-muted-foreground">Choose 2–4 models</p>
          </div>
        ) : null}
        <ModelPickerContent
          environmentId={props.environmentId}
          {...(onSelectAuto !== undefined && props.selectedModels === undefined
            ? {
                autoSelected: autoShown,
                autoOpensChat: props.autoOpensChat,
                onSelectAuto: () => {
                  if (props.disabled) return;
                  onSelectAuto();
                  setIsMenuOpen(false);
                },
              }
            : {})}
          autoMenu={autoMenu}
          activeInstanceId={activeInstanceId}
          model={props.model}
          {...(props.selectedModels !== undefined ? { selectedModels: props.selectedModels } : {})}
          {...(props.onToggleModel
            ? {
                onToggleModel: (instanceId: ProviderInstanceId, model: string) => {
                  if (!props.disabled) props.onToggleModel?.(instanceId, model);
                },
              }
            : {})}
          lockedProvider={props.lockedProvider}
          lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
          instanceEntries={props.instanceEntries}
          {...(props.keybindings ? { keybindings: props.keybindings } : {})}
          modelOptionsByInstance={props.modelOptionsByInstance}
          terminalOpen={props.terminalOpen ?? false}
          onRequestClose={() => setIsMenuOpen(false)}
          {...(props.onOpenProviderSetup ? { onOpenProviderSetup: props.onOpenProviderSetup } : {})}
          {...(props.getModelDisabledReason
            ? { getModelDisabledReason: props.getModelDisabledReason }
            : {})}
          activeModelOptions={props.activeModelOptions}
          accountSession={props.accountSession}
          usedInstanceIds={props.usedInstanceIds}
          balanceAccounts={props.balanceAccounts}
          accountPinned={props.accountPinned}
          {...(showReasoningColumn ? { reasoningColumn: props.reasoningColumn } : {})}
          onInstanceModelChange={handleInstanceModelChange}
        />
        {props.selectedModels === undefined && !autoShown ? (
          <ChatGptSharingControl provider={activeEntry?.snapshot ?? null} />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
});

/**
 * The composer's effort dial: the label's own colour sweeping a half ring over a firm track,
 * so it reads as a setting rather than a loading spinner. It glows from Max up and burns
 * coral at Ultracode. Scales with the trigger's cap height.
 */
function EffortGaugeIcon(props: { readonly effort: EffortDisplay }) {
  const gauge = effortGauge(props.effort);
  const tone = props.effort.accent ?? "currentColor";
  return (
    <svg
      viewBox={`0 0 ${gauge.width} ${gauge.height}`}
      className="h-[1.15cap] w-auto overflow-visible"
      fill="none"
      strokeLinecap="round"
      strokeWidth={gauge.stroke}
      style={
        props.effort.fx >= 3
          ? {
              filter: `drop-shadow(0 0 ${props.effort.fx >= 4 ? 2.5 : 1.5}px color-mix(in srgb, ${tone} 80%, transparent))`,
            }
          : undefined
      }
    >
      <path d={gauge.track} stroke="currentColor" strokeOpacity={0.55} />
      {gauge.fill ? <path d={gauge.fill} stroke={tone} /> : null}
    </svg>
  );
}
