import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { useAccountName } from "~/hooks/useAccountName";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItemStatus,
  OrchestrationProjectShell,
  ServerProvider,
  ProviderDriverKind,
  ProviderInstanceId,
  OrchestrationV2Subagent,
  ThreadAutoModel,
} from "@t3tools/contracts";
import {
  resolveSubagentMetadata,
  subagentDetailPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { autoModelSubagentNote } from "@t3tools/client-runtime/auto-model";
import { getExplicitModelEffortLabel, resolveSelectableModel } from "@t3tools/shared/model";
import { acpSpeedChoices } from "@t3tools/shared/acpComposer";
import { getTraitsSpeedDisplay, TraitsSpeedIcon } from "./TraitsSpeed";
import type { ReactNode } from "react";
import {
  BotIcon,
  CheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  FolderIcon,
  GitBranchIcon,
  RouteIcon,
  TerminalIcon,
} from "lucide-react";
import { WorkingStatusIndicator } from "../WorkingStatusIndicator";
import { ThreadHoverCard } from "../ThreadHoverCard";
import { MiddleTruncate } from "../ui/middle-truncate";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { cn } from "~/lib/utils";
import { deriveProviderInstanceEntries, shouldShowInstanceBadge } from "../../providerInstances";

/** Geometry and preview limits stay identical in lineage and timeline tooltips. */
export function SubagentTooltipContent(props: {
  title: string;
  model: string | null;
  providerInstanceId: ProviderInstanceId;
  origin: OrchestrationV2Subagent["origin"];
  modelSelection?: OrchestrationV2Subagent["modelSelection"];
  provider?: ServerProvider | undefined;
  /** The environment's instances; with several accounts on one provider, the card names this one. */
  providers?: ReadonlyArray<ServerProvider> | undefined;
  driver?: ProviderDriverKind | undefined;
  elapsed?: ReactNode;
  /** How Auto picked the model it runs on, when it did. */
  autoModel?: ThreadAutoModel | undefined;
  parentThread?: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath"> | undefined;
  childThread?:
    | Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath" | "modelSelection">
    | undefined;
  parentProject?: Pick<OrchestrationProjectShell, "workspaceRoot"> | undefined;
  childProject?: Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot"> | undefined;
  status: OrchestrationV2TurnItemStatus;
  result?: string | null | undefined;
  progress?: string | null | undefined;
}) {
  const { modelLabel, workspace: metadata } = resolveSubagentMetadata({
    ...props,
    modelOptions: (props.modelSelection ?? props.childThread?.modelSelection)?.options,
  });
  const labelName = usePrivacyLabel();
  const accountName = useAccountName();
  const preview = subagentDetailPreview(props);
  const model = props.model?.trim();
  const modelSlug = props.provider
    ? resolveSelectableModel(props.provider.driver, model, props.provider.models)
    : model;
  const providerModel = props.provider?.models.find((candidate) => candidate.slug === modelSlug);
  const childSelection =
    props.modelSelection ??
    (props.origin === "app_owned" ? props.childThread?.modelSelection : undefined);
  const childModel = props.provider
    ? (resolveSelectableModel(
        props.provider.driver,
        childSelection?.model,
        props.provider.models,
      ) ?? childSelection?.model.trim())
    : childSelection?.model.trim();
  const provider = props.provider;
  const matchingSelection =
    childModel === (modelSlug ?? model) && childSelection?.instanceId === props.providerInstanceId
      ? childSelection
      : undefined;
  const effort = getExplicitModelEffortLabel(matchingSelection, providerModel?.capabilities);
  const speed = provider
    ? providerModel?.capabilities?.optionDescriptors
        ?.map((descriptor) => {
          const saved = matchingSelection?.options?.find((option) => option.id === descriptor.id);
          if (
            descriptor.id === "fastMode" &&
            descriptor.type === "boolean" &&
            typeof saved?.value === "boolean"
          ) {
            return getTraitsSpeedDisplay(provider.driver, {
              ...descriptor,
              currentValue: saved.value,
            });
          }
          if (
            ((provider.driver === "codex" && descriptor.id === "serviceTier") ||
              acpSpeedChoices(descriptor) !== null) &&
            descriptor.type === "select" &&
            typeof saved?.value === "string" &&
            descriptor.options.some((option) => option.id === saved.value)
          ) {
            return getTraitsSpeedDisplay(provider.driver, {
              ...descriptor,
              currentValue: saved.value,
            });
          }
          return null;
        })
        .find(Boolean)
    : undefined;
  const driver = props.provider?.driver ?? props.driver;
  const entries = deriveProviderInstanceEntries(props.providers ?? []);
  const entry = entries.find((candidate) => candidate.instanceId === props.provider?.instanceId);
  const account = entry
    ? accountName(entry.instanceId, entry.displayName, props.provider?.driver)
    : props.provider?.displayName != null
      ? accountName(props.provider.instanceId, props.provider.displayName, props.provider.driver)
      : driver;
  const showInstanceBadge = entry !== undefined && shouldShowInstanceBadge(entry, entries);
  const working = ["running", "in_progress", "pending", "waiting"].includes(props.status);
  const failed = ["failed", "error"].includes(props.status);
  const StatusIcon = working
    ? WorkingStatusIndicator
    : failed
      ? CircleXIcon
      : props.status === "completed"
        ? CheckIcon
        : CircleDashedIcon;
  return (
    <ThreadHoverCard title={props.title}>
      <div className="flex min-w-0 items-center gap-2">
        {driver ? (
          <ProviderInstanceIcon
            model={providerModel ?? model ?? childSelection?.model}
            driverKind={driver}
            displayName={account ?? driver}
            accentColor={entry?.accentColor}
            acpRegistryIconUrl={props.provider?.iconUrl}
            // Same treatment as the sidebar card: accent dot, account in the label.
            showBadge={showInstanceBadge && entry?.accentColor !== undefined}
            iconClassName="size-3 shrink-0 grayscale opacity-60"
          />
        ) : (
          <BotIcon className="size-3 shrink-0" />
        )}
        <span className="inline-flex min-w-0 items-center gap-1 text-foreground/75">
          <span className="min-w-0 truncate">
            {showInstanceBadge ? `${modelLabel} · ${account}` : modelLabel}
          </span>
          {effort || speed?.speedIcon ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              {effort ? " · " : null}
              {speed?.speedIcon && provider ? (
                <TraitsSpeedIcon provider={provider.driver} speedIcon={speed.speedIcon} size="xs" />
              ) : null}
              {effort}
            </span>
          ) : null}
        </span>
      </div>
      {props.autoModel ? (
        <div className="flex min-w-0 items-start gap-2">
          <RouteIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0">{autoModelSubagentNote(props.autoModel)}</span>
        </div>
      ) : null}
      <div className="flex min-w-0 items-center justify-between gap-4">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-sm font-medium",
            working
              ? "text-info-foreground"
              : failed
                ? "text-error-foreground"
                : props.status === "completed"
                  ? "text-success-foreground"
                  : "text-muted-foreground",
          )}
        >
          <StatusIcon aria-hidden className="size-3 shrink-0" />
          {props.status === "pending" ? "Starting" : threadRelationshipStatusLabel(props.status)}
        </span>
        {props.elapsed}
      </div>
      {metadata.map(({ label, value }) => {
        const Icon = label === "Branch" ? GitBranchIcon : FolderIcon;
        return (
          <div key={label} className="flex min-w-0 items-center gap-2">
            <Icon aria-hidden className="size-3 shrink-0" />
            <span className="sr-only">{label}</span>
            <MiddleTruncate
              value={labelName(
                label === "Project" ? "Project" : label === "Branch" ? "Branch" : "Folder",
                label === "Project" ? (props.childProject?.id ?? value) : value,
                value,
              )}
              className="flex"
              showTitle={false}
            />
          </div>
        );
      })}
      {preview ? (
        <div className="flex min-w-0 items-start gap-2">
          <TerminalIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span className="line-clamp-2 min-w-0 wrap-break-word">{preview}</span>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}
