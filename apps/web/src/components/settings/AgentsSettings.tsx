import {
  AGENT_BEHAVIOR_NOTE,
  AGENT_BEHAVIOR_RESET_LABEL,
  AGENT_BEHAVIOR_RESET_PATCH,
  AGENT_BEHAVIOR_SLIDERS,
  AGENT_BEHAVIOR_TITLE,
  agentBehaviorPatch,
  agentBehaviorSliderState,
  agentTokenCostLine,
  type AgentBehaviorSlider,
} from "@t3tools/client-runtime/state/agent-behavior";
import {
  agentBehaviorLevels,
  AuthDiagnosticsReadScope,
  DEFAULT_AGENT_BEHAVIOR,
  MAX_HEAVY_SLOTS,
  MIN_HEAVY_SLOTS,
  type AgentBehaviorLevels,
  type UnifiedSettings,
} from "@t3tools/contracts";
import type { AgentTokenLevel } from "@t3tools/shared/agentTokenEstimates";
import { LockIcon, LockOpenIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AgentLevelSlider } from "./AgentLevelSlider";
import { AGENTS_SETTINGS_EXTENSIONS } from "./agentsExtensions";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const selectAgentBehavior = (settings: UnifiedSettings) => settings.agentBehavior;
const selectHeavySlots = (settings: UnifiedSettings) => settings.heavySlots;

/**
 * Settings > Agents: five stepped sliders for how agents work in every chat on this server.
 * The page opens locked so a stray click can't change every agent; Unlock lasts until you leave.
 */
export function AgentsSettings() {
  const { environment } = useSettingsScope();
  const levels = agentBehaviorLevels(useScopedSettings(selectAgentBehavior));
  const heavySlots = useScopedSettings(selectHeavySlots);
  const updateSettings = useUpdateScopedSettings();
  const canWrite = useScopedSettingsWriteAllowed();
  const [unlocked, setUnlocked] = useState(false);
  // A click on a locked slider lights up the lock for a moment.
  const [nudged, setNudged] = useState(false);
  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (nudgeTimer.current !== null) clearTimeout(nudgeTimer.current);
    },
    [],
  );
  if (!environment?.serverConfig)
    return (
      <SettingsPageContainer>Connect a computer to change how agents work.</SettingsPageContainer>
    );
  const changed = AGENT_BEHAVIOR_SLIDERS.some(
    (slider) => levels[slider.key] !== DEFAULT_AGENT_BEHAVIOR[slider.key],
  );
  const locked = !unlocked || !canWrite;
  const endNudge = () => {
    if (nudgeTimer.current !== null) clearTimeout(nudgeTimer.current);
    nudgeTimer.current = null;
    setNudged(false);
  };
  const nudge = () => {
    // A second click restarts the highlight instead of ending on the first click's timer.
    if (nudgeTimer.current !== null) clearTimeout(nudgeTimer.current);
    setNudged(true);
    nudgeTimer.current = setTimeout(endNudge, 1200);
  };
  return (
    <SettingsPageContainer>
      <SettingsSection title={AGENT_BEHAVIOR_TITLE} variant="plain" id="agents">
        <div className="space-y-3">
          <p className="px-3 text-xs leading-normal text-muted-foreground sm:px-4">
            {AGENT_BEHAVIOR_NOTE}
          </p>
          <div className="flex items-center justify-between gap-3 px-3 sm:px-4">
            <p
              className={cn(
                "text-xs leading-normal transition-colors duration-150",
                nudged ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {!canWrite
                ? "Only the owner of this computer can change these."
                : locked
                  ? "Locked so a stray click can't change anything."
                  : "Unlocked. Changes save right away and lock again when you leave this page."}
            </p>
            {canWrite ? (
              <Button
                variant="outline"
                size="xs"
                aria-label={locked ? "Unlock agent settings" : "Lock agent settings"}
                attention={nudged}
                // Same width locked and unlocked, so it doesn't shift when toggled.
                className="min-w-[4.75rem] shrink-0"
                onClick={() => {
                  endNudge();
                  setUnlocked(locked);
                }}
              >
                {locked ? <LockIcon /> : <LockOpenIcon />}
                {locked ? "Unlock" : "Lock"}
              </Button>
            ) : null}
          </div>
          {AGENT_BEHAVIOR_SLIDERS.map((slider) => (
            <SettingsGroup key={slider.key}>
              <AgentLevelRow
                slider={slider}
                levels={levels}
                locked={locked}
                onLockedPress={nudge}
                onChange={(index) =>
                  updateSettings(agentBehaviorPatch(slider.key, slider.levels[index]!.level))
                }
              />
            </SettingsGroup>
          ))}
          <SettingsGroup>
            <SettingsRow
              id="agents-heavy-slots"
              serverScoped
              compactControl
              title="Heavy commands at once"
              description="Typechecks and test suites from all agents share these slots."
              control={
                <HeavySlotsInput
                  key={heavySlots}
                  value={heavySlots}
                  disabled={locked}
                  onCommit={(value) => updateSettings({ heavySlots: value })}
                />
              }
            />
          </SettingsGroup>
          {AGENTS_SETTINGS_EXTENSIONS.map((ext) => (
            <SettingsGroup key={ext.id}>
              <ext.SettingsRow environmentId={environment.environmentId} />
            </SettingsGroup>
          ))}
          {/* The link's own padding brings its text in line with the controls above. */}
          <div className="flex justify-end px-1.25 sm:px-2.25">
            <Button
              variant="link"
              size="xs"
              disabled={!changed || locked}
              onClick={() => updateSettings(AGENT_BEHAVIOR_RESET_PATCH)}
            >
              {AGENT_BEHAVIOR_RESET_LABEL}
            </Button>
          </div>
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function HeavySlotsInput({
  value,
  disabled,
  onCommit,
}: {
  value: number;
  disabled: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  return (
    <Input
      size="sm"
      type="number"
      min={MIN_HEAVY_SLOTS}
      max={MAX_HEAVY_SLOTS}
      disabled={disabled}
      className="w-full sm:w-20"
      value={draft}
      onChange={(event) => {
        setDraft(event.target.value);
        const parsed = Number(event.target.value);
        if (Number.isInteger(parsed) && parsed >= MIN_HEAVY_SLOTS && parsed <= MAX_HEAVY_SLOTS) {
          onCommit(parsed);
        }
      }}
      onBlur={() => setDraft(String(value))}
      aria-label="Heavy commands at once"
    />
  );
}

function AgentLevelRow(props: {
  readonly slider: AgentBehaviorSlider;
  readonly levels: AgentBehaviorLevels;
  readonly locked: boolean;
  readonly onLockedPress: () => void;
  readonly onChange: (index: number) => void;
}) {
  const { slider, levels } = props;
  const { options, index, option, defaultIndex } = agentBehaviorSliderState(slider, levels);
  return (
    <SettingsRow
      id={`agents-${slider.key}`}
      serverScoped
      compactControl
      title={slider.title}
      control={<span className="text-sm text-muted-foreground">{option.label}</span>}
    >
      <div className="space-y-2 pb-3">
        <AgentLevelSlider
          label={slider.title}
          options={options.map((candidate) => candidate.label)}
          index={index}
          defaultIndex={defaultIndex}
          onChange={props.onChange}
          locked={props.locked}
          onLockedPress={props.onLockedPress}
        />
        <p className="max-w-xl text-xs leading-normal text-muted-foreground">{option.copy}</p>
        {slider.key === "tokens" ? (
          <TokenCostLine level={levels.tokens} />
        ) : option.hint ? (
          <p className="text-xs text-muted-foreground">{option.hint}</p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

/**
 * What this level adds to each request, from the server's measured text and your last 7 days.
 * Hover shows one row per harness you used; nothing shows until the server answers.
 */
function TokenCostLine({ level }: { readonly level: AgentTokenLevel }) {
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const result = useEnvironmentQuery(
    canRead && environmentId !== null
      ? serverEnvironment.agentTokenCost({ environmentId, input: {} })
      : null,
  );
  const view = agentTokenCostLine(level, result.data);
  if (view === null) return null;
  if (view.rows.length === 0)
    return <p className="text-xs text-muted-foreground tabular-nums">{view.line}</p>;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <p
            tabIndex={0}
            className="w-fit cursor-help text-xs text-muted-foreground tabular-nums underline decoration-dotted underline-offset-2 outline-none focus-visible:text-foreground"
          />
        }
      >
        {view.line}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="space-y-0.5 tabular-nums">
          {view.rows.map((row) => (
            <p key={row.harness}>{row.text}</p>
          ))}
          {view.footer === null ? null : (
            <p className="pt-1 text-muted-foreground">{view.footer}</p>
          )}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
