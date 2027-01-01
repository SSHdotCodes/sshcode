import { usePrivacyMode, usePrivateComputers } from "../../hooks/usePrivacyMode";
import { SettingsGroup } from "./SettingsGroup";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { useAtomValue } from "@effect/atom-react";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { closeOnceSaved } from "../../lib/closeOnceSaved";
import { keepTypedName } from "../../lib/renameFailedToast";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type AcpRegistryUrlAuthAction,
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_QWEN_DISPLAY_NAME,
  MODELSCOPE_QWEN_INSTANCE_ID,
  MODELSCOPE_SHARED_KEY_ID,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProjectId,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  SharedKeyId,
  resolveEnvironmentMachineKind,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { providerInstanceEdit } from "@t3tools/shared/serverSettings";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "../../hooks/useSettings";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { cn } from "../../lib/utils";
import { resolveAppModelSelectionState } from "../../modelSelection";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp, getRelativeTimeState } from "../../timestampFormat";
import {
  ConnectionStatusDot,
  connectionPhaseDotClassName,
  connectionPhasePingClassName,
} from "../ConnectionStatusDot";
import {
  isProviderSettingsUpdateCandidate,
  isProviderUpdateActive,
  type ProviderSettingsUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { ProviderUpdatesAction } from "../ProviderUpdatesAction";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { ListState } from "../ui/list-state";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import { ExpandableText } from "./ExpandableText";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { deriveProviderSettingsFields } from "./ProviderSettingsForm";
import { UsageProviderSettings } from "./UsageProviderSettings";
import { SharedKeysSettings } from "./SharedKeysSettings";
import { ApiKeysSettings } from "./ApiKeysSettings";
import { ProviderSetupSection, readAntigravityAuthMethod } from "./ProviderSetupSection";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { CodexSetupSection, CodexManagedRuntimeFields } from "./CodexSetupSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import { providerClients } from "./providerDriverMeta";
import { searchableSetting } from "./settingsSearch";
import {
  backgroundActivityOverrideSettings,
  buildProviderInstanceUpdatePatch,
  durationToSeconds,
  PROVIDER_HEALTH_INTERVAL_STEP_SECONDS,
} from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useRelativeTimeTick,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import {
  buildProviderEnvironmentOptions,
  buildProviderInstanceOverridePatch,
  classifyProviderEnvironmentAccess,
  isProviderSettingsEnvironmentAvailable,
  type ProviderEnvironmentAccess,
  type ProviderOperateAccess,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
} from "./ProviderSettingsPanel.logic";

function modelListChanges(current: ReadonlyArray<string>, next: ReadonlyArray<string>) {
  const currentSet = new Set(current);
  const nextSet = new Set(next.map((model) => model.trim()).filter(Boolean));
  return [...new Set([...currentSet, ...nextSet])]
    .filter((model) => currentSet.has(model) !== nextSet.has(model))
    .map((model) => ({ model, selected: nextSet.has(model) }));
}

function providerConfigString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Whether a reset would erase a key or password that is saved only here. A shared key stays. */
function savesOwnSecret(instance: ProviderInstanceConfig): boolean {
  const definition = providerClients.get(instance.driver);
  return (
    (instance.environment ?? []).some(
      (variable) => variable.sensitive && variable.sharedKey === undefined,
    ) ||
    (definition !== undefined &&
      deriveProviderSettingsFields(definition).some(
        (field) => field.secret && providerConfigString(instance.config, field.key) !== null,
      ))
  );
}

const PROVIDER_SETTINGS = providerClients.definitions.map((definition) => ({
  provider: definition.driverKind,
  hasDefaultInstance: definition.hasDefaultInstance !== false,
}));

function configuredBinaryPath(config: unknown): string {
  if (config === null || typeof config !== "object" || !("binaryPath" in config)) return "";
  return typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
}

function ProviderLastChecked({ lastCheckedAt }: { lastCheckedAt: string | null }) {
  const nowMs = useRelativeTimeTick();
  const lastCheckedRelative = getRelativeTimeState(lastCheckedAt, nowMs);

  if (lastCheckedRelative.status === "missing") {
    return null;
  }

  if (lastCheckedRelative.status === "invalid") {
    return <span>Checked unavailable</span>;
  }

  return (
    <span>
      {lastCheckedRelative.suffix ? (
        <>
          Checked <span className="tabular-nums">{lastCheckedRelative.value}</span>{" "}
          {lastCheckedRelative.suffix}
        </>
      ) : (
        <>Checked {lastCheckedRelative.value}</>
      )}
    </span>
  );
}

function providerEnvironmentDetail(
  environment: EnvironmentPresentation,
  hideNames: boolean,
): string {
  if (environment.entry.target._tag === "PrimaryConnectionTarget") return "This computer";
  if (environment.relayManaged) return "T3 Connect";
  if (environment.entry.target._tag === "SshConnectionTarget") return "SSH";
  if (isDesktopLocalConnectionTarget(environment.entry.target)) return "On this computer";
  return (hideNames ? null : environment.displayUrl) ?? "Another computer";
}

// Shared by the editor grid and the placeholder states so switching devices
// never changes the card's footprint.
const providerCardHeightClassName =
  "@min-[48rem]/providers:h-[min(44rem,calc(100dvh-11rem))] @min-[48rem]/providers:min-h-[32rem]";

/**
 * Same chrome as the provider editor (section heading, floating device tabs,
 * tall card) for states that cannot render provider settings yet.
 */
function ProviderSettingsPlaceholder({
  deviceTabs,
  icon,
  title,
  description,
  children,
}: {
  readonly deviceTabs?: ReactNode;
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  return (
    <SettingsSection {...searchableSetting("providers")} variant="plain">
      {deviceTabs ? (
        <div className="flex min-h-11 min-w-0 items-center px-3 sm:px-4">{deviceTabs}</div>
      ) : null}
      <SettingsGroup
        divided={false}
        className={cn(
          providerCardHeightClassName,
          "scrollbar-gutter-both flex overflow-x-hidden overflow-y-auto",
        )}
      >
        <Empty>
          <EmptyMedia variant="icon">{icon}</EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{title}</EmptyTitle>
            <EmptyDescription>{description}</EmptyDescription>
          </EmptyHeader>
          {children ? <EmptyContent className="max-w-xl">{children}</EmptyContent> : null}
        </Empty>
      </SettingsGroup>
    </SettingsSection>
  );
}

function EnvironmentUnavailablePlaceholder({
  environment,
  access,
  deviceTabs,
}: {
  readonly environment: EnvironmentPresentation;
  readonly access: Exclude<ProviderEnvironmentAccess, { kind: "editable" | "read-only" }>;
  readonly deviceTabs?: ReactNode;
}) {
  const isLoading = access.kind === "loading";
  const title = isLoading
    ? "Loading provider settings"
    : access.kind === "error"
      ? "Could not connect to this computer"
      : "Provider settings are unavailable";
  // Keep the description to a short status; the raw failure can be a
  // multi-paragraph CLI dump, so it goes below, clamped and expandable.
  const description = isLoading
    ? access.reason === "permissions"
      ? "Checking what this session is allowed to change."
      : `Waiting for ${environment.label}'s configuration.`
    : connectionStatusTitle(environment.connection);
  const error = isLoading ? null : environment.connection.error;
  // No spinner: this state can persist indefinitely for a wedged device, and a
  // continuously repainting animation would run the whole time.
  return (
    <ProviderSettingsPlaceholder
      deviceTabs={deviceTabs}
      icon={
        <EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(environment.serverConfig)} />
      }
      title={title}
      description={description}
    >
      {error ? (
        <ExpandableText
          key={environment.environmentId}
          text={error}
          className="w-full text-left font-mono text-xs leading-relaxed text-muted-foreground"
        />
      ) : null}
    </ProviderSettingsPlaceholder>
  );
}

interface ProviderSettingsTarget {
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
  readonly scoped?: boolean;
  readonly environmentIds?: readonly EnvironmentId[];
  /**
   * The project's checkouts on the selected environment, if a project is in
   * scope. The enable toggle writes each one's override so they never diverge.
   */
  readonly projectIds?: readonly ProjectId[];
}

export function ProviderSettingsPanel(target: ProviderSettingsTarget) {
  return (
    <SettingsPageContainer className="@container/providers gap-8">
      <ProviderSettingsPanelContent
        key={`${target.environmentId ?? ""}:${target.instanceId ?? ""}`}
        {...target}
      />
    </SettingsPageContainer>
  );
}

function ProviderSettingsPanelContent(target: ProviderSettingsTarget) {
  const { environments: catalog, isReady } = useEnvironments();
  const environments = usePrivateComputers(catalog);
  const hideNames = usePrivacyMode();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const searchTargetId = useSettingsSearchTargetId();
  const options = useMemo(
    () =>
      buildProviderEnvironmentOptions(environments, primaryEnvironmentId, target.environmentIds),
    [environments, primaryEnvironmentId, target.environmentIds],
  );
  // Raw user intent; the effective selection is re-derived every render so a
  // device that drops out of the catalog falls back without erasing the pick —
  // if it reappears (e.g. after a reconnect) the selection is restored.
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(
    target.environmentId ?? primaryEnvironmentId,
  );
  const targetEnvironmentMissing =
    target.environmentId !== undefined &&
    selectedEnvironmentId === target.environmentId &&
    !options.some((environment) => environment.environmentId === target.environmentId);
  const effectiveEnvironmentId =
    target.scoped || targetEnvironmentMissing
      ? target.environmentId
      : resolveSelectedProviderEnvironmentId(options, selectedEnvironmentId, primaryEnvironmentId);
  const selectedEnvironment =
    options.find((environment) => environment.environmentId === effectiveEnvironmentId) ?? null;
  const selectedEnvironmentCanRenderSettings =
    selectedEnvironment !== null &&
    isProviderSettingsEnvironmentAvailable({
      connectionPhase: selectedEnvironment.connection.phase,
      hasServerConfig: selectedEnvironment.serverConfig !== null,
    });
  const searchableEnvironmentId = options.find((environment) =>
    isProviderSettingsEnvironmentAvailable({
      connectionPhase: environment.connection.phase,
      hasServerConfig: environment.serverConfig !== null,
    }),
  )?.environmentId;
  const searchableCursorEnvironmentId = options.find(
    (environment) =>
      environment.serverConfig?.environment.platform.os === "darwin" &&
      isProviderSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: true,
      }),
  )?.environmentId;
  useEffect(() => {
    if (
      !target.scoped &&
      searchTargetId === searchableSetting("cursor-keychain-usage").id &&
      (!selectedEnvironmentCanRenderSettings ||
        selectedEnvironment?.serverConfig?.environment.platform.os !== "darwin") &&
      searchableCursorEnvironmentId !== undefined
    ) {
      setSelectedEnvironmentId(searchableCursorEnvironmentId);
      return;
    }
    if (
      !target.scoped &&
      (searchTargetId === searchableSetting("provider-health-check-interval").id ||
        searchTargetId === searchableSetting("usage-providers").id) &&
      !selectedEnvironmentCanRenderSettings &&
      searchableEnvironmentId !== undefined
    ) {
      setSelectedEnvironmentId(searchableEnvironmentId);
    }
  }, [
    searchTargetId,
    searchableCursorEnvironmentId,
    searchableEnvironmentId,
    selectedEnvironment,
    selectedEnvironmentCanRenderSettings,
    target.scoped,
  ]);
  const onlyPrimaryDevice =
    options.length === 1 && options[0]?.entry.target._tag === "PrimaryConnectionTarget";
  const deviceTabs =
    !target.scoped && !onlyPrimaryDevice && options.length > 0 ? (
      <ScrollArea radius="none" hideScrollbars scrollFade className="h-11 min-w-0 flex-1">
        <ToggleGroup
          aria-label="Computers"
          variant="segmented"
          className="my-2"
          value={effectiveEnvironmentId ? [effectiveEnvironmentId] : []}
          onValueChange={(next) => {
            const environment = options.find((option) => option.environmentId === next[0]);
            if (environment) setSelectedEnvironmentId(environment.environmentId);
          }}
        >
          {options.map((environment) => {
            const machine = resolveEnvironmentMachineKind(environment.serverConfig);
            const detail = providerEnvironmentDetail(environment, hideNames);
            const statusText = connectionStatusTitle(environment.connection);
            return (
              <Tooltip key={environment.environmentId}>
                <TooltipTrigger
                  render={
                    <Toggle value={environment.environmentId}>
                      <EnvironmentMachineIcon
                        kind={machine}
                        className="size-3.5 shrink-0"
                        aria-hidden
                      />
                      <span className="max-w-40 truncate">{environment.label}</span>
                      {environment.connection.phase !== "connected" ? (
                        <ConnectionStatusDot
                          dotClassName={connectionPhaseDotClassName(environment.connection.phase)}
                          pingClassName={connectionPhasePingClassName(environment.connection.phase)}
                        />
                      ) : null}
                      <span className="sr-only">
                        {detail}, {statusText}
                      </span>
                    </Toggle>
                  }
                />
                <TooltipPopup side="top">
                  {detail} · {statusText}
                </TooltipPopup>
              </Tooltip>
            );
          })}
        </ToggleGroup>
      </ScrollArea>
    ) : null;

  return (
    <>
      {targetEnvironmentMissing ? (
        <ProviderSettingsPlaceholder
          deviceTabs={deviceTabs}
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title="Computer unavailable"
          description="Reconnect this computer to set up its provider, or select another one."
        />
      ) : null}
      {options.length === 0 && !targetEnvironmentMissing ? (
        <ProviderSettingsPlaceholder
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={isReady ? "No connected computers" : "Loading computers"}
          description={
            isReady
              ? "Connect a computer before configuring providers."
              : "Checking connected computers."
          }
        />
      ) : null}

      {selectedEnvironment ? (
        <SelectedEnvironmentProviderSettings
          key={selectedEnvironment.environmentId}
          environment={selectedEnvironment}
          deviceTabs={deviceTabs}
          targetInstanceId={
            target.environmentId === undefined ||
            selectedEnvironment.environmentId === target.environmentId
              ? target.instanceId
              : undefined
          }
          projectIds={target.projectIds ?? []}
        />
      ) : null}
    </>
  );
}

function SelectedEnvironmentProviderSettings({
  environment,
  deviceTabs,
  targetInstanceId,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  return (
    <RemoteSessionGatedProviderSettings
      environment={environment}
      deviceTabs={deviceTabs}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
    />
  );
}

function RemoteSessionGatedProviderSettings({
  environment,
  deviceTabs,
  targetInstanceId,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const sessionState = useEnvironmentSessionState(environment.environmentId);
  const operateAccess = resolveRemoteOperateAccess({
    session: sessionState.data,
    isPending: sessionState.isPending,
    hasError: sessionState.hasError,
  });
  return (
    <AccessGatedProviderSettings
      environment={environment}
      operateAccess={operateAccess}
      deviceTabs={deviceTabs}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
    />
  );
}

function AccessGatedProviderSettings({
  environment,
  operateAccess,
  deviceTabs,
  targetInstanceId,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly operateAccess: ProviderOperateAccess;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess,
  });
  const unavailable = access.kind === "editable" || access.kind === "read-only" ? null : access;
  // Null until the settings were shown once. After that they wait behind the notice while the
  // connection is lost: the picked provider, an open dialog and what is half typed stay.
  const [readOnly, setReadOnly] = useState<boolean | null>(null);
  if (unavailable === null && readOnly !== (access.kind === "read-only")) {
    setReadOnly(access.kind === "read-only");
  }
  return (
    <>
      {unavailable !== null ? (
        <EnvironmentUnavailablePlaceholder
          environment={environment}
          access={unavailable}
          deviceTabs={deviceTabs}
        />
      ) : null}
      {readOnly !== null ? (
        <div className={unavailable === null ? "contents" : "hidden"}>
          <EnvironmentProviderSettings
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
            readOnly={readOnly}
            deviceTabs={deviceTabs}
            targetInstanceId={targetInstanceId}
            projectIds={projectIds}
          />
        </div>
      ) : null}
    </>
  );
}

export function EnvironmentProviderSettings({
  environmentId,
  environmentLabel,
  readOnly = false,
  deviceTabs,
  targetInstanceId,
  projectIds = [],
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  /** The project's checkouts on this environment, if a project is in scope. */
  readonly projectIds?: readonly ProjectId[];
  /**
   * Grey out and freeze every write control when this session's credential
   * lacks `providers:manage` on the environment. Selecting providers
   * still works so the real configuration stays readable; switches, forms,
   * are inert so no write is offered and then rejected.
   */
  readonly readOnly?: boolean;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canRefreshProviders = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const updateModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const toggleModelFavorite = useToggleEnvironmentModelFavorite(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const serverProviders =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  // Older servers decode an unknown providerInstances key away, so sending
  // a project override patch would silently do nothing. Hide the switch
  // instead of offering a control that can never take effect.
  const supportsProjectProviderOverrides =
    useServerConfigs().get(environmentId)?.environment.capabilities
      .projectProviderInstanceOverrides === true;
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const finishedUpdates = serverProviders
    .filter(
      (provider) =>
        provider.enabled &&
        provider.updateState?.previousVersion &&
        provider.updateState.finishedAt,
    )
    .sort((a, b) => b.updateState!.finishedAt!.localeCompare(a.updateState!.finishedAt!));
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const uninstallAcpRegistryManagedBinary = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    { reportFailure: false },
  );
  const acceptAcpRegistryUrlAuth = useAtomCommand(serverEnvironment.acceptAcpRegistryUrlAuth, {
    reportFailure: false,
  });
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [isAddInstanceDialogOpen, setIsAddInstanceDialogOpen] = useState(false);
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | null>(
    targetInstanceId ?? null,
  );
  const [updatingProviderInstanceIds, setUpdatingProviderInstanceIds] = useState<
    ReadonlySet<ProviderInstanceId>
  >(() => new Set());
  const refreshingRef = useRef(false);
  const updatingInstanceIdsRef = useRef<Set<ProviderInstanceId>>(new Set());

  const acceptUrlAuthentication = useCallback(
    (instanceId: ProviderInstanceId, action: AcpRegistryUrlAuthAction) => {
      void acceptAcpRegistryUrlAuth({
        environmentId,
        input: { instanceId, elicitationId: action.elicitationId },
      }).then((result) => {
        if (result._tag === "Success" && !result.value.accepted) {
          toastManager.add({
            type: "warning",
            title: "Authentication request expired",
            description: "Refresh the provider and start the authentication flow again.",
          });
          return;
        }
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not continue authentication",
            description:
              error instanceof Error ? error.message : "The authentication request expired.",
          });
        }
      });
    },
    [acceptAcpRegistryUrlAuth, environmentId],
  );

  const providerUpdateCandidateByInstanceId = useMemo(
    () =>
      new Map(
        serverProviders
          .filter(isProviderSettingsUpdateCandidate)
          .map((candidate) => [candidate.instanceId, candidate]),
      ),
    [serverProviders],
  );
  const visibleProviderSettings = PROVIDER_SETTINGS.filter(
    (providerSettings) =>
      providerSettings.provider !== "cursor" ||
      serverProviders.some(
        (provider) =>
          provider.instanceId === defaultInstanceIdForDriver(ProviderDriverKind.make("cursor")),
      ),
  );
  const textGenerationModelSelection = resolveAppModelSelectionState(settings, serverProviders);
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const providerHealthPreset = getBackgroundActivityPresetSettings(
    resolvedBackgroundActivity.profile,
  ).providerHealthRefreshInterval;
  const providerHealthRefreshIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.providerHealthRefreshInterval,
  );
  const defaultProviderHealthRefreshIntervalSeconds = durationToSeconds(providerHealthPreset);
  const lastCheckedAt =
    serverProviders.length > 0
      ? serverProviders.reduce(
          (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
          serverProviders[0]!.checkedAt,
        )
      : null;

  const refreshProviders = useCallback(() => {
    if (refreshingRef.current || !readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    void (async () => {
      const result = await refreshServerProviders({
        environmentId,
        input: { refreshModels: true },
      });
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not check the providers",
          description: error instanceof Error ? error.message : "Try again.",
        });
      }
    })();
  }, [environmentId, refreshServerProviders]);

  const runProviderUpdate = useCallback(
    async (
      candidate: Pick<ProviderSettingsUpdateCandidate, "driver" | "instanceId">,
      targetVersion?: string,
      undoId?: string,
    ) => {
      if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
      // Ref-based re-entry guard, mirroring refreshProviders: a state updater
      // may run after this function returns, so it cannot gate the dispatch.
      if (updatingInstanceIdsRef.current.has(candidate.instanceId)) {
        return;
      }
      updatingInstanceIdsRef.current.add(candidate.instanceId);
      setUpdatingProviderInstanceIds((previous) => new Set(previous).add(candidate.instanceId));

      const result = await updateProvider({
        environmentId,
        input: {
          provider: candidate.driver,
          instanceId: candidate.instanceId,
          ...(targetVersion ? { targetVersion } : {}),
          ...(undoId ? { undoId } : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not update ${PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver}`,
            description:
              error instanceof Error
                ? error.message
                : "The provider update command could not be started.",
          }),
        );
      }
      updatingInstanceIdsRef.current.delete(candidate.instanceId);
      setUpdatingProviderInstanceIds((previous) => {
        if (!previous.has(candidate.instanceId)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(candidate.instanceId);
        return next;
      });
    },
    [environmentId, updateProvider],
  );

  interface InstanceRow {
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
    readonly driver: ProviderDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const defaultSlotIdsBySource = new Set<string>(
    visibleProviderSettings.map((providerSettings) =>
      String(defaultInstanceIdForDriver(providerSettings.provider)),
    ),
  );

  const rows: InstanceRow[] = [];
  const visibleDriverKinds = new Set<ProviderDriverKind>(
    visibleProviderSettings.map((providerSettings) => providerSettings.provider),
  );

  for (const providerSettings of visibleProviderSettings) {
    const driver = providerSettings.provider;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    // Step Code registers its default only after the environment discovers the binary.
    const detectedStepCode =
      driver === "stepCode"
        ? serverProviders.find(
            (provider) => provider.instanceId === defaultInstanceId && provider.driver === driver,
          )
        : undefined;
    const effectiveInstance: ProviderInstanceConfig = explicitInstance ?? {
      driver,
      ...(detectedStepCode === undefined
        ? {}
        : {
            enabled: detectedStepCode.enabled,
            ...(detectedStepCode.trainsOnContent === true ? { trainsOnContent: true } : {}),
          }),
    };
    const isDirty = explicitInstance !== undefined;
    const hasDefaultSlot =
      providerSettings.hasDefaultInstance || isDirty || detectedStepCode !== undefined;
    if (
      hasDefaultSlot &&
      (driver === "codex" ||
        driver === "claudeAgent" ||
        isDirty ||
        resolveProviderInstanceEnabled(effectiveInstance) ||
        defaultInstanceId === targetInstanceId)
    ) {
      rows.push({
        instanceId: defaultInstanceId,
        instance: effectiveInstance,
        driver,
        isDefault: true,
        isDirty,
      });
    }
    for (const [id, instance] of instancesByDriver.get(providerSettings.provider) ?? []) {
      if (id === defaultInstanceId) continue;
      const isBuiltInModelScope = id === MODELSCOPE_QWEN_INSTANCE_ID;
      rows.push({
        instanceId: id,
        instance,
        driver: instance.driver,
        isDefault: isBuiltInModelScope,
        ...(isBuiltInModelScope ? { isDirty: true } : {}),
      });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      rows.push({
        instanceId: id,
        instance,
        driver: instance.driver,
        isDefault: defaultSlotIdsBySource.has(String(id)),
      });
    }
  }
  const modelScopeInstanceId = ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID);
  const builtInModelScopeInstance: ProviderInstanceConfig = {
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
    enabled: true,
    trainsOnContent: true,
    hideLimitRing: true,
    config: { source: "registry", agentId: "qwen-code" },
    environment: [
      {
        name: MODELSCOPE_API_KEY_ENV,
        value: "",
        sensitive: true,
        sharedKey: SharedKeyId.make(MODELSCOPE_SHARED_KEY_ID),
      },
    ],
  };
  const showBuiltInModelScope = !(modelScopeInstanceId in (settings.providerInstances ?? {}));
  if (showBuiltInModelScope) {
    rows.push({
      instanceId: modelScopeInstanceId,
      instance: builtInModelScopeInstance,
      driver: ProviderDriverKind.make("acpRegistry"),
      isDefault: true,
      isDirty: false,
    });
  }
  const effectiveProviderInstancesForSharedKeys = showBuiltInModelScope
    ? {
        ...settings.providerInstances,
        [modelScopeInstanceId]: builtInModelScopeInstance,
      }
    : settings.providerInstances;

  const targetInstanceMissing =
    targetInstanceId !== undefined &&
    selectedInstanceId === targetInstanceId &&
    !rows.some((row) => row.instanceId === targetInstanceId);
  const selectedRow =
    rows.find((row) => row.instanceId === selectedInstanceId) ??
    (targetInstanceMissing ? null : (rows[0] ?? null));
  // The newest update stands above the list, the picked provider's own in its panel when that can
  // still be undone. Accounts of one agent share its update, so they share the line too.
  const lastUpdate = finishedUpdates[0];
  const selectedUpdate = finishedUpdates.find(
    (provider) =>
      provider.instanceId === selectedRow?.instanceId &&
      provider.updateState?.undoId &&
      provider.updateState.undoId !== lastUpdate?.updateState?.undoId,
  );
  const updateNote = (
    provider: (typeof serverProviders)[number] | undefined,
    className?: string,
  ) => {
    const receipt = provider?.updateState;
    if (!provider || !receipt?.message || !receipt.finishedAt) return null;
    return (
      <div
        className={cn("flex min-w-0 items-center gap-2 text-xs text-muted-foreground", className)}
        role="status"
      >
        <span className="min-w-0 break-words">
          {receipt.message} ·{" "}
          <time dateTime={receipt.finishedAt}>
            {formatDayAwareTimestamp(receipt.finishedAt, settings.timestampFormat)}
          </time>
        </span>
        {receipt.undoId && canManageProviders ? (
          <Button
            variant="ghost-muted"
            size="xs"
            disabled={updatingProviderInstanceIds.has(provider.instanceId)}
            title={`Restore ${receipt.previousVersion}`}
            onClick={() => void runProviderUpdate(provider, undefined, receipt.undoId)}
          >
            Undo
          </Button>
        ) : null}
      </div>
    );
  };

  const updateProviderInstance = async (
    row: InstanceRow,
    next: ProviderInstanceConfig,
    options?: {
      readonly textGenerationModelSelection?: Parameters<
        typeof buildProviderInstanceUpdatePatch
      >[0]["textGenerationModelSelection"];
    },
  ) => {
    const { providerInstances: _providerInstances, ...patch } = buildProviderInstanceUpdatePatch({
      settings,
      instanceId: row.instanceId,
      instance: next,
      textGenerationModelSelection: options?.textGenerationModelSelection,
    });
    const result = await persistProviderInstance(
      providerInstanceEdit(
        row.instanceId,
        row.instance,
        next,
        settings.providerInstances[row.instanceId] !== undefined,
      ),
      patch,
    );
    const name = next.displayName === row.instance.displayName ? undefined : next.displayName;
    if (result._tag === "Failure" && name) {
      const unconfirmed = isUnconfirmed(result);
      const error = unconfirmed ? null : squashAtomCommandFailure(result);
      const toastId = keepTypedName(
        unconfirmed
          ? "Check the provider name before trying again"
          : "Could not update provider instance",
        name,
        "Provider name hidden.",
        error instanceof Error ? error.message : undefined,
      );
      if (unconfirmed)
        closeOnceSaved(
          toastId,
          serverEnvironment.settingsValueAtom(environmentId),
          (saved) => saved?.providerInstances[row.instanceId]?.displayName === name,
        );
    } else {
      toastCommandFailure(
        result,
        "Could not update provider instance",
        next.config !== row.instance.config || next.environment !== row.instance.environment
          ? { unconfirmed: "Check the provider settings before trying again." }
          : undefined,
      );
    }
    return result._tag === "Success";
  };

  const deleteProviderInstance = async (row: InstanceRow) => {
    const updateResult = await persistProviderInstance({
      operation: "remove",
      instanceId: row.instanceId,
    });
    const agentId =
      row.driver === ProviderDriverKind.make("acpRegistry") &&
      providerConfigString(row.instance.config, "source") !== "local"
        ? providerConfigString(row.instance.config, "agentId")
        : null;
    if (updateResult._tag === "Failure") {
      toastCommandFailure(
        updateResult,
        "Could not delete provider instance",
        agentId !== null
          ? { unconfirmed: "Check whether the provider was deleted. Its managed files may remain." }
          : undefined,
      );
      return;
    }

    if (agentId === null) return;

    // The server decides from its latest settings whether this was the last
    // instance using the managed agent. A client-side snapshot check can race
    // two removals and make both callers skip cleanup.
    const uninstallResult = await uninstallAcpRegistryManagedBinary({
      environmentId,
      input: { agentId },
    });
    if (isUnconfirmed(uninstallResult)) {
      toastCommandFailure(uninstallResult, "Provider deleted, but managed files remain", {
        unconfirmed: "Provider deleted. Its managed files may still be on the computer.",
      });
    } else if (uninstallResult._tag === "Failure") {
      const error = squashAtomCommandFailure(uninstallResult);
      toastManager.add({
        type: "warning",
        title: "Provider deleted, but managed files remain",
        description: error instanceof Error ? error.message : "Managed binary cleanup failed.",
      });
    }
  };

  const resetDefaultInstance = async (row: InstanceRow, name: string) => {
    // Nothing brings back a key typed here, so only then it asks first.
    if (savesOwnSecret(row.instance)) {
      const message = `Reset ${name}?\nIts saved keys are removed too.`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return;
    }
    const result = await persistProviderInstance({
      operation: "remove",
      instanceId: row.instanceId,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not reset provider instance",
        description: error instanceof Error ? error.message : "The settings update failed.",
      });
    }
  };

  const renderProviderInstance = (row: InstanceRow, mode: "list" | "editor") => {
    const driverOption = providerClients.get(row.driver);
    const liveProvider = serverProviders.find(
      (candidate) => candidate.instanceId === row.instanceId,
    );
    const updateCandidate = providerUpdateCandidateByInstanceId.get(row.instanceId);
    const isInstanceUpdateRunning =
      updatingProviderInstanceIds.has(row.instanceId) ||
      (liveProvider !== undefined && isProviderUpdateActive(liveProvider));
    const showInlineUpdateButton = updateCandidate !== undefined;
    const canRunInlineUpdate = updateCandidate !== undefined && !isInstanceUpdateRunning;
    const modelPreferences = settings.providerModelPreferences?.[row.instanceId] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    const favoriteModels = Arr.filterMap(settings.favorites ?? [], (favorite) =>
      favorite.provider === row.instanceId ? Result.succeed(favorite.model) : Result.failVoid,
    );
    const resetLabel = driverOption?.label ?? String(row.driver);
    const representativeProjectId = projectIds[0];
    const writeProjectOverride = (next: boolean | undefined) => {
      updateSettings({
        projectSettingsOverrideKeys: ["providerInstances"],
        projectProviderInstanceId: row.instanceId,
        projectSettingsOverrides: buildProviderInstanceOverridePatch(
          settings,
          projectIds,
          row.instanceId,
          next,
        ),
      });
    };
    const projectOverride =
      representativeProjectId === undefined || !supportsProjectProviderOverrides
        ? undefined
        : {
            value:
              settings.projectSettingsOverrides[representativeProjectId]?.providerInstances?.[
                row.instanceId
              ]?.enabled,
            effectiveEnabled: resolveProjectProviderInstanceEnabled(
              settings,
              representativeProjectId,
              row.instanceId,
            ),
            onChange: (next: boolean) => writeProjectOverride(next),
            onReset: () => writeProjectOverride(undefined),
          };

    return (
      <ProviderInstanceCard
        key={row.instanceId}
        environmentId={environmentId}
        acpProjects={projects}
        projectOverride={projectOverride}
        onAcceptUrlAuth={
          readOnly ? undefined : (action) => acceptUrlAuthentication(row.instanceId, action)
        }
        instanceId={row.instanceId}
        instance={row.instance}
        sharedKeys={settings.sharedKeys}
        driverOption={driverOption}
        liveProvider={liveProvider}
        mode={mode}
        selected={mode === "list" && selectedRow?.instanceId === row.instanceId}
        onSelect={mode === "list" ? () => setSelectedInstanceId(row.instanceId) : undefined}
        readOnly={readOnly}
        runtime={
          mode === "editor" &&
          row.driver === "codex" &&
          readCodexSetupMode(row.instance.config) === "managed" ? (
            <CodexManagedRuntimeFields
              environmentId={environmentId}
              instanceId={row.instanceId}
              provider={liveProvider}
            />
          ) : undefined
        }
        canWriteSettings={canWriteSettings}
        setup={
          mode === "editor" && row.driver === "antigravity" ? (
            <ProviderSetupSection
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={row.instanceId}
              provider={liveProvider}
              binaryPath={configuredBinaryPath(row.instance.config)}
              authMethod={readAntigravityAuthMethod(row.instance.config)}
              enabled={resolveProviderInstanceEnabled(row.instance)}
              readOnly={readOnly}
              onEnable={() => updateProviderInstance(row, { ...row.instance, enabled: true })}
            />
          ) : mode === "editor" &&
            row.driver === "codex" &&
            readCodexSetupMode(row.instance.config) === "managed" ? (
            <CodexSetupSection
              environmentId={environmentId}
              instanceId={row.instanceId}
              provider={liveProvider}
              mode={readCodexSetupMode(row.instance.config)}
              enabled={resolveProviderInstanceEnabled(row.instance)}
              readOnly={readOnly}
              onModeChange={(setupMode) =>
                updateProviderInstance(row, {
                  ...row.instance,
                  enabled: true,
                  config: {
                    ...(row.instance.config !== null && typeof row.instance.config === "object"
                      ? row.instance.config
                      : {}),
                    enabled: true,
                    setupMode,
                  },
                })
              }
            />
          ) : mode === "editor" &&
            !readOnly &&
            liveProvider &&
            (liveProvider.setup?.canAuthenticate ||
              (liveProvider.driver === "muse" && liveProvider.installed) ||
              (liveProvider.driver === "acpRegistry" && liveProvider.installed)) ? (
            <ProviderAuthenticationSection
              key={`${environmentId}:${row.instanceId}`}
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={row.instanceId}
              provider={liveProvider}
              readOnly={readOnly}
            />
          ) : mode === "editor" &&
            !readOnly &&
            row.driver === "cursor" &&
            liveProvider?.setup?.canAuthenticate === false ? (
            <SettingsRow
              title="Cursor account"
              description="Using CURSOR_API_KEY. Remove it from this provider's environment to use browser sign-in."
            />
          ) : null
        }
        onUpdate={(next) => {
          const wasEnabled = resolveProviderInstanceEnabled(row.instance);
          const isDisabling = next.enabled === false && wasEnabled;
          const shouldClearTextGen =
            isDisabling &&
            textGenInstanceId === row.instanceId &&
            readEnvironmentScope(environmentId, AuthSettingsWriteScope);
          return updateProviderInstance(
            row,
            next,
            shouldClearTextGen
              ? {
                  textGenerationModelSelection:
                    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                }
              : undefined,
          );
        }}
        onDelete={
          mode === "editor" && !row.isDefault ? () => deleteProviderInstance(row) : undefined
        }
        updateNote={mode === "editor" ? updateNote(selectedUpdate, "px-3 sm:px-4") : undefined}
        headerAction={
          mode === "editor" && row.isDefault && row.isDirty ? (
            <SettingResetButton
              label={`${resetLabel} provider settings`}
              onClick={() => resetDefaultInstance(row, resetLabel)}
            />
          ) : null
        }
        hiddenModels={modelPreferences.hiddenModels}
        favoriteModels={favoriteModels}
        modelOrder={modelPreferences.modelOrder}
        onHiddenModelsChange={(next, affectedModels) => {
          const hidden = new Set(next);
          const models =
            affectedModels ??
            modelListChanges(modelPreferences.hiddenModels, next).map((change) => change.model);
          void updateModelPreferences({
            setModelsHidden: models.map((model) => ({
              provider: row.instanceId,
              model,
              hidden: hidden.has(model),
            })),
          });
        }}
        onToggleFavorite={(model) => {
          void toggleModelFavorite(row.instanceId, model);
        }}
        onFavoriteModelsChange={(next) => {
          void updateModelPreferences({
            setModelFavorites: modelListChanges(favoriteModels, next).map(
              ({ model, selected }) => ({ provider: row.instanceId, model, favorite: selected }),
            ),
          });
        }}
        onModelOrderChange={(modelOrder) => {
          void updateModelPreferences({
            setProviderModelOrder: { provider: row.instanceId, modelOrder },
          });
        }}
        onInstallRecommended={
          !readOnly &&
          liveProvider?.compatibilityAdvisory?.message &&
          liveProvider.compatibilityAdvisory.recommendedVersion &&
          liveProvider.versionAdvisory?.canInstallVersion
            ? () => {
                void runProviderUpdate(
                  liveProvider,
                  liveProvider.compatibilityAdvisory?.recommendedVersion ?? undefined,
                );
              }
            : undefined
        }
        onRunUpdate={
          !readOnly && showInlineUpdateButton && updateCandidate
            ? () => {
                if (canRunInlineUpdate) void runProviderUpdate(updateCandidate);
              }
            : undefined
        }
        isUpdating={isInstanceUpdateRunning}
      />
    );
  };

  return (
    <>
      <SettingsSection
        {...searchableSetting("providers")}
        variant="plain"
        titleAction={
          !readOnly ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    onClick={() => setIsAddInstanceDialogOpen(true)}
                    aria-label="Add provider"
                  >
                    <PlusIcon />
                  </Button>
                }
              />
              <TooltipPopup side="top">Add provider</TooltipPopup>
            </Tooltip>
          ) : null
        }
        headerAction={
          <div className="flex min-w-0 items-center gap-2">
            <ProviderUpdatesAction />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={isRefreshingProviders || !canRefreshProviders}
                    aria-busy={isRefreshingProviders}
                    onClick={() => void refreshProviders()}
                  >
                    <RefreshIcon refreshing={isRefreshingProviders} />
                    <span className="sr-only">Refresh provider status</span>
                    <span className="hidden min-w-0 truncate ps-0.5 sm:inline">
                      {isRefreshingProviders ? (
                        "Refreshing providers"
                      ) : (
                        <ProviderLastChecked lastCheckedAt={lastCheckedAt} />
                      )}
                    </span>
                  </Button>
                }
              />
              <TooltipPopup side="top">Refresh provider status</TooltipPopup>
            </Tooltip>
          </div>
        }
      >
        {deviceTabs ? (
          <div className="flex min-h-11 min-w-0 items-center gap-2 px-3 sm:px-4">{deviceTabs}</div>
        ) : null}
        {updateNote(lastUpdate, "px-3 py-1.5 sm:px-4")}
        {readOnly ? (
          <SettingsGroup divided={false} className="overflow-hidden">
            <SettingsRow
              title="Limited permissions"
              description={`This session can view ${environmentLabel}'s providers but can't change their settings.`}
            />
          </SettingsGroup>
        ) : null}
        <SettingsGroup
          divided={false}
          className={cn(
            providerCardHeightClassName,
            "overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:grid-cols-[17rem_minmax(0,1fr)]",
          )}
        >
          <div className="border-b border-border/60 bg-sidebar @min-[48rem]/providers:flex @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-col @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0">
            <ScrollArea
              scrollFade
              chainVerticalScroll
              className="@max-[48rem]/providers:h-auto @max-[48rem]/providers:max-h-[min(20rem,46dvh)] @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-1"
            >
              <div className="grid grid-cols-1 divide-y divide-border/50 @min-[30rem]/providers:grid-cols-2 @min-[48rem]/providers:grid-cols-1">
                {rows.map((row) => renderProviderInstance(row, "list"))}
                {!readOnly ? (
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground transition-colors outline-none odd:col-span-full hover:bg-sidebar-row-hover hover:text-foreground focus-visible:bg-sidebar-row-hover focus-visible:text-foreground"
                    onClick={() => setIsAddInstanceDialogOpen(true)}
                  >
                    {/* As wide as a provider's logo, so the words start under the names. */}
                    <span className="flex size-5 shrink-0 items-center justify-center">
                      <PlusIcon className="size-4" />
                    </span>
                    Add provider
                  </button>
                ) : null}
              </div>
            </ScrollArea>
          </div>

          <div className="min-w-0 @min-[48rem]/providers:min-h-0">
            {selectedRow ? (
              <ScrollArea
                key={selectedRow.instanceId}
                scrollFade
                chainVerticalScroll
                className="@min-[48rem]/providers:h-full"
              >
                <div className="divide-y divide-border/50 px-2 pb-6 sm:px-3 [&>*]:py-4 [&>*:first-child]:pt-3 [&>*:last-child]:pb-4">
                  {renderProviderInstance(selectedRow, "editor")}
                </div>
              </ScrollArea>
            ) : (
              <ListState
                title={targetInstanceMissing ? "Provider unavailable" : "No providers configured"}
                description={
                  targetInstanceMissing
                    ? "Select another provider to view its settings."
                    : readOnly
                      ? "A provider needs to be added on this computer."
                      : "Choose Add provider to set up models for your chats."
                }
              />
            )}
          </div>
        </SettingsGroup>
      </SettingsSection>

      <ApiKeysSettings selectedEnvironmentId={environmentId} />

      <SharedKeysSettings
        key={`shared-keys-${environmentId}`}
        environmentId={environmentId}
        sharedKeys={settings.sharedKeys}
        providerInstances={effectiveProviderInstancesForSharedKeys}
        readOnly={readOnly ?? false}
      />

      <UsageProviderSettings
        key={environmentId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sources={settings.usageLimitSources}
        cursorKeychainUsageEnabled={settings.cursorKeychainUsageEnabled}
        readOnly={readOnly}
      />

      <SettingsSection title="Advanced">
        <SettingsRow
          id={searchableSetting("provider-health-check-interval").id}
          title={
            <span className="inline-flex items-center gap-1.5">
              {searchableSetting("provider-health-check-interval").title}
              <PolicyTooltip>
                Background activity in General decides whether a check that is due may run. Your own
                interval shows there as Advanced.
              </PolicyTooltip>
            </span>
          }
          description="Refresh provider status, versions, and models in the background. 0 turns it off."
          resetAction={
            providerHealthRefreshIntervalSeconds !== defaultProviderHealthRefreshIntervalSeconds ? (
              <span
                inert={!canWriteSettings}
                className={!canWriteSettings ? "opacity-50" : undefined}
              >
                <SettingResetButton
                  label="provider health check interval"
                  onClick={() =>
                    updateSettings(
                      backgroundActivityOverrideSettings(settings, {
                        providerHealthRefreshInterval: undefined,
                      }),
                    )
                  }
                />
              </span>
            ) : null
          }
          control={
            <div
              inert={!canWriteSettings}
              aria-disabled={!canWriteSettings || undefined}
              className={cn(
                "flex shrink-0 items-center gap-2",
                !canWriteSettings && "opacity-50 select-none",
              )}
            >
              <IntervalSecondsField
                label="Provider health check interval"
                value={providerHealthRefreshIntervalSeconds}
                step={PROVIDER_HEALTH_INTERVAL_STEP_SECONDS}
                onCommit={(seconds) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(settings, {
                      providerHealthRefreshInterval: Duration.seconds(seconds),
                    }),
                  )
                }
              />
            </div>
          }
        />
      </SettingsSection>

      {isAddInstanceDialogOpen && !readOnly ? (
        <AddProviderInstanceDialog
          open
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          onOpenChange={setIsAddInstanceDialogOpen}
          onCreated={setSelectedInstanceId}
        />
      ) : null}
    </>
  );
}
