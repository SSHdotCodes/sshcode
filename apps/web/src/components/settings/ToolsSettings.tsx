import { useAccountName } from "../../hooks/useAccountName";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import {
  countProviderAgentToolOverrides,
  filterAgentToolDescriptors,
  replaceAgentToolPolicy,
  resetProviderAgentTools,
  resolveAgentToolSetting,
  setAllProviderAgentToolsEnabled,
  setGlobalAgentToolEnabled,
  setProviderAgentToolEnabled,
  setAgentToolGroupEnabled,
  groupAgentToolDescriptors,
  agentToolSummary,
} from "@t3tools/client-runtime/agent-tools";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  AgentToolPolicy,
  AgentToolsState,
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { agentToolsEnvironment, serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { ListState } from "../ui/list-state";
import { Switch } from "../ui/switch";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { McpServersSettings } from "./McpServersSettings";
import { SharedSkillsSettings } from "./SharedSkillsSettings";

/** Every tool at once clears single choices too, so it takes a named button, not a switch. */
function BulkToolActions({
  label,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => onChange(true)}
        aria-label={`Enable all ${label}`}
      >
        Enable all
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => onChange(false)}
        aria-label={`Disable all ${label}`}
      >
        Disable all
      </Button>
    </div>
  );
}

type AgentTool = AgentToolsState["tools"][number];

/** One group: its switch, and its tools once it is opened or a search finds some of them. */
function ToolGroup({
  group,
  tools,
  shownTools,
  policy,
  provider,
  providerIds,
  searching,
  disabled,
  save,
}: {
  readonly group: string;
  readonly tools: ReadonlyArray<AgentTool>;
  readonly shownTools: ReadonlyArray<AgentTool>;
  readonly policy: AgentToolPolicy;
  readonly provider: ServerProvider | undefined;
  readonly providerIds: ReadonlyArray<ProviderInstanceId>;
  readonly searching: boolean;
  readonly disabled: boolean;
  readonly save: (policy: AgentToolPolicy) => void;
}) {
  const [opened, setOpened] = useState(false);
  // What a search found is in view at once; a group can still be folded away while it lasts.
  const [foldedSearch, setFoldedSearch] = useState(false);
  if (!searching && foldedSearch) setFoldedSearch(false);
  const open = searching ? !foldedSearch : opened;
  const providerId = provider?.instanceId;
  const accountName = useAccountName();
  const providerName = provider
    ? accountName(provider.instanceId, provider.displayName ?? provider.driver, provider.driver)
    : "All providers";
  const title = group.slice(0, 1).toUpperCase() + group.slice(1);
  const enabledCount = tools.filter(
    (tool) => resolveAgentToolSetting(policy, tool.name, providerId).enabled,
  ).length;
  const mixed = enabledCount > 0 && enabledCount < tools.length;

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => (searching ? setFoldedSearch(!next) : setOpened(next))}
    >
      <SettingsRow
        serverScoped
        compactControl
        className="relative"
        title={
          // The whole row opens it; the switch lies above.
          <CollapsibleTrigger className="group flex items-center gap-1 rounded-md text-left outline-none before:absolute before:inset-0 before:rounded-lg focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring">
            {title}
            <ChevronRightIcon
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
        }
        description={
          <span className="line-clamp-1">{tools.map((tool) => tool.title).join(", ")}</span>
        }
        control={
          <div className="relative flex items-center gap-3">
            <span className="text-xs text-muted-foreground tabular-nums">
              {mixed
                ? `${enabledCount} of ${tools.length} on`
                : `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`}
            </span>
            <Switch
              aria-label={`${providerName}: all ${group.endsWith("tools") ? group : `${group} tools`}`}
              checked={enabledCount === tools.length}
              mixed={mixed}
              disabled={disabled}
              onCheckedChange={(enabled) =>
                save(setAgentToolGroupEnabled(policy, tools, Boolean(enabled), providerId))
              }
            />
          </div>
        }
      />
      <CollapsiblePanel>
        <div className="border-t border-border/50 pl-3 *:not-first:border-t *:not-first:border-border/50 sm:pl-4 [&>[data-slot=settings-row]]:rounded-none">
          {shownTools.map((tool) => {
            const setting = resolveAgentToolSetting(policy, tool.name, providerId);
            const overrideCount =
              providerId === undefined
                ? countProviderAgentToolOverrides(policy, tool.name, providerIds)
                : 0;
            const notes = [
              tool.readonly ? "Read only" : null,
              overrideCount > 0
                ? `${overrideCount} ${overrideCount === 1 ? "provider has its" : "providers have their"} own choice`
                : null,
              setting.source === "provider-tool"
                ? `Chosen for this provider. ${resolveAgentToolSetting(policy, tool.name).enabled ? "On" : "Off"} for all providers.`
                : null,
            ].filter((note) => note !== null);
            return (
              <SettingsRow
                key={tool.name}
                serverScoped
                compactControl
                title={tool.title}
                description={agentToolSummary(tool.description)}
                status={notes.join(" · ") || undefined}
                control={
                  <Switch
                    aria-label={`${providerName}: ${tool.title}`}
                    checked={setting.enabled}
                    disabled={disabled}
                    onCheckedChange={(enabled) =>
                      save(
                        providerId === undefined
                          ? setGlobalAgentToolEnabled(policy, tool.name, Boolean(enabled))
                          : setProviderAgentToolEnabled(
                              policy,
                              providerId,
                              tool.name,
                              Boolean(enabled),
                            ),
                      )
                    }
                  />
                }
              />
            );
          })}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** Skills & tools: the shared skill library, then which SSHCode tools agents get. */
export function ToolsSettingsPanel() {
  const { environment, scope, connectedEnvironments } = useSettingsScope();
  const privateLabel = usePrivacyLabel();
  const skills = (
    <SharedSkillsSettings
      environmentId={environment?.environmentId ?? null}
      environmentLabel={
        environment ? privateLabel("Computer", environment.environmentId, environment.label) : null
      }
      showMachineNote={connectedEnvironments.length > 1}
      providers={environment?.serverConfig?.providers}
      defaults={environment?.serverConfig?.mcpServerSettings === true}
    />
  );
  if (!environment?.serverConfig) {
    return (
      <SettingsPageContainer>
        {skills}
        <SettingsSection title="Tools">
          <ListState
            size="compact"
            title="No computer connected"
            description={
              scope.kind === "environment"
                ? `Reconnect ${privateLabel("Computer", scope.environmentId, scope.label)} to manage its tools.`
                : "Connect a computer to manage its tools."
            }
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <ToolsEnvironmentSettings
      key={environment.environmentId}
      environmentId={environment.environmentId}
      providers={environment.serverConfig.providers}
      supported={environment.serverConfig.agentToolsSettings === true}
      skills={
        <>
          {skills}
          {environment.serverConfig.mcpServerSettings && (
            <McpServersSettings
              key={environment.environmentId}
              environmentId={environment.environmentId}
            />
          )}
        </>
      }
    />
  );
}

function ToolsEnvironmentSettings({
  environmentId,
  providers,
  supported,
  skills,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly supported: boolean;
  readonly skills: ReactNode;
}) {
  // One choice covers every project on the computer, so the rows lock when a project is picked.
  const { scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const query = useEnvironmentQuery(
    supported ? agentToolsEnvironment.state({ environmentId, input: {} }) : null,
  );
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "agent tool settings update",
    reportFailure: false,
  });
  const [search, setSearch] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const selectedProvider = providers.find((provider) => provider.instanceId === selectedProviderId);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<AgentToolPolicy | null>(null);
  // One press on "all" can replace many single choices, so the page can bring them back.
  const [bulk, setBulk] = useState<Record<"before" | "after", AgentToolPolicy> | null>(null);
  const writeInFlight = useRef(false);
  const state = query.data;
  const policy = optimistic ?? state?.policy;
  useEffect(() => {
    // A successful background retry can replace a retained acknowledged policy too.
    if (!saving && query.isSuccess) setOptimistic(null);
  }, [query.data, query.isSuccess, saving]);
  const visibleTools = useMemo(
    () => filterAgentToolDescriptors(state?.tools ?? [], search),
    [search, state?.tools],
  );
  const providerIds = useMemo(() => providers.map((provider) => provider.instanceId), [providers]);
  const groups = useMemo(() => groupAgentToolDescriptors(state?.tools ?? []), [state?.tools]);
  const disabled = saving || !canWrite || policy === undefined;
  const searching = search.trim() !== "";
  const accountName = useAccountName();
  const nameFor = (provider: ServerProvider) =>
    accountName(provider.instanceId, provider.displayName ?? provider.driver, provider.driver);
  const selectedName = selectedProvider && nameFor(selectedProvider);
  const refreshTools = useAtomCommand(agentToolsEnvironment.refresh, {
    label: "refresh agent tools",
    reportFailure: false,
  });
  const reload = useCallback(async () => {
    if (writeInFlight.current) return;
    writeInFlight.current = true;
    setSaving(true);
    try {
      const result = await refreshTools({ environmentId, input: {} });
      if (result._tag === "Success") setOptimistic(null);
    } finally {
      writeInFlight.current = false;
      setSaving(false);
    }
  }, [environmentId, refreshTools]);

  const save = useCallback(
    async (nextPolicy: AgentToolPolicy, remember = false) => {
      if (!state || writeInFlight.current || !canWrite || Equal.equals(policy, nextPolicy)) return;
      writeInFlight.current = true;
      setSaving(true);
      setSaveError(null);
      const previousPolicy = policy ?? state.policy;
      setOptimistic(nextPolicy);
      try {
        const result = await updateSettings({
          environmentId,
          input: { patch: { agentToolPolicy: nextPolicy } },
        });
        if (result._tag === "Failure") {
          setOptimistic(previousPolicy);
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            setSaveError(
              error instanceof Error ? error.message : "The tool settings were not saved.",
            );
          }
        } else {
          setOptimistic(result.value.agentToolPolicy);
          setBulk(
            remember ? { before: previousPolicy, after: result.value.agentToolPolicy } : null,
          );
        }
        const refreshed = await refreshTools({ environmentId, input: {} });
        if (refreshed._tag === "Success") setOptimistic(null);
      } catch (error) {
        setOptimistic(previousPolicy);
        setSaveError(error instanceof Error ? error.message : "The tool settings were not saved.");
      } finally {
        writeInFlight.current = false;
        setSaving(false);
      }
    },
    [canWrite, environmentId, policy, refreshTools, state, updateSettings],
  );

  const saveAll = (after: AgentToolPolicy) => {
    void save(after, true);
  };
  const undoable =
    bulk !== null && Equal.equals(policy, bulk.after) && !Equal.equals(bulk.before, bulk.after);

  if (!supported) {
    return (
      <SettingsPageContainer>
        {skills}
        <SettingsSection {...searchableSetting("tools")}>
          <ListState
            title="Update SSHCode on this computer to manage tools"
            description="This host does not support SSHCode tool settings yet. No request was sent to the older host."
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  const shownGroups = Array.from(groups).flatMap(([group, tools]) => {
    const shownTools = tools.filter((tool) => visibleTools.includes(tool));
    return shownTools.length > 0 ? [{ group, tools, shownTools }] : [];
  });

  return (
    <SettingsPageContainer>
      {skills}
      <SettingsSection
        {...searchableSetting("tools")}
        title="SSHCode tools"
        headerAction={
          selectedProvider && policy?.providers[selectedProvider.instanceId] !== undefined ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled || isProjectScope}
              onClick={() => saveAll(resetProviderAgentTools(policy, selectedProvider.instanceId))}
            >
              Use the choices for all providers
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-3 px-3 pt-2 pb-3 sm:px-4">
          <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
            What agents can do in SSHCode. Tools that come with an agent or a plugin are not
            affected. A choice for one provider wins over the one for all providers.
          </p>
          <div className="flex flex-wrap gap-2">
            <Select
              value={selectedProvider?.instanceId ?? ""}
              onValueChange={(value) => setSelectedProviderId(value ?? "")}
            >
              <SelectTrigger className="w-full sm:w-72" aria-label="Tool settings provider">
                <SelectValue>{selectedName ?? "All providers"}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">All providers</SelectItem>
                {providers.map((provider) => (
                  <SelectItem key={provider.instanceId} value={provider.instanceId}>
                    {nameFor(provider)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              placeholder="Search tools"
              aria-label="Search SSHCode tools"
              className="min-w-48 flex-1"
            />
          </div>
          {query.error ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-4 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive"
            >
              <span>Could not load the tool catalog: {query.error}</span>
              <Button size="xs" variant="outline" onClick={() => void reload()}>
                Try again
              </Button>
            </div>
          ) : null}
          {saveError ? (
            <p role="alert" className="text-xs text-destructive">
              Tool settings were not saved: {saveError}
            </p>
          ) : null}
          {!canWrite ? (
            <p className="text-xs text-muted-foreground">
              This connection has read-only access. Ask for settings write permission to change
              tools.
            </p>
          ) : null}
        </div>

        {!state && query.isPending ? (
          <ListState
            loading
            title="Loading SSHCode tools"
            description="Loading the tool catalog."
          />
        ) : null}
        {state && policy !== undefined && !searching ? (
          <SettingsRow
            serverScoped
            title={selectedProvider ? `All tools for ${selectedName}` : "All SSHCode tools"}
            description={
              selectedProvider
                ? "Turns every tool on or off for this provider only."
                : "Turns every tool on or off for all providers, and clears what you chose for a single provider."
            }
            status={
              undoable ? (
                <InlineButton disabled={disabled} onClick={() => void save(bulk.before)}>
                  Undo and bring back your choices
                </InlineButton>
              ) : undefined
            }
            control={
              <BulkToolActions
                label={selectedProvider ? `tools for ${selectedName}` : "SSHCode tools globally"}
                disabled={disabled}
                onChange={(enabled) =>
                  saveAll(
                    selectedProvider
                      ? setAllProviderAgentToolsEnabled(
                          policy,
                          selectedProvider.instanceId,
                          enabled,
                        )
                      : replaceAgentToolPolicy(enabled),
                  )
                }
              />
            }
          />
        ) : null}
        {state && policy !== undefined
          ? shownGroups.map(({ group, tools, shownTools }) => (
              <ToolGroup
                key={group}
                group={group}
                tools={tools}
                shownTools={shownTools}
                policy={policy}
                provider={selectedProvider}
                providerIds={providerIds}
                searching={searching}
                disabled={disabled}
                save={(next) => void save(next)}
              />
            ))
          : null}
        {state && shownGroups.length === 0 ? (
          <ListState
            title="No tools found"
            description="Try a tool name, description, or group."
            align="center"
          />
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
