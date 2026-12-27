import {
  HARNESS_MASCOT_IDS,
  HARNESS_MASCOTS,
  type HarnessMascotId,
} from "@t3tools/shared/harnessMascots";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import { useNavigate } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useResolvedTheme, useUiMode } from "../../hooks/useTheme";
import { useWrappedOffer } from "../../state/wrapped";
import { useChosenPet, useDesktopMascotPreference } from "../chat/DesktopMascot";
import { DiscordProfileSetting } from "../discord/DiscordProfile";
import { playShow, reducedMotionQuery, useShowPreference, type ShowId } from "../fun/shows";
import { HarnessMascot } from "../HarnessMascot";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Playful things. None of them changes what agents do. */
export function FunSettingsPanel() {
  const desktopMascot = useDesktopMascotPreference();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const wrappedYear = useWrappedOffer();
  const navigate = useNavigate();
  const still = useMediaQuery(reducedMotionQuery);
  return (
    <SettingsPageContainer>
      <SettingsSection id="fun-pets" title="Pets">
        <SettingsRow
          {...searchableSetting("desktop-mascot")}
          description="A little companion beside the chat. Click it to pet it."
          control={
            <Switch
              checked={desktopMascot.enabled}
              onCheckedChange={desktopMascot.setEnabled}
              aria-label="Desktop pet"
            />
          }
        />
        {desktopMascot.enabled ? <PetChoice /> : null}
      </SettingsSection>

      <SettingsSection id="fun-shows" title="Small shows">
        <ShowRow
          id="swarm-stampede"
          description="When three or more subagents start at once, the window shakes and their pets run by."
        />
        <ShowRow
          id="victory-dance"
          description="When a swarm is done and most of it worked out, its pets line up and dance."
        />
        <ShowRow id="merge-confetti" description="Confetti when you merge a pull request here." />
        {still ? (
          <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
            This computer asks for reduced motion, so nothing here plays.
          </p>
        ) : null}
      </SettingsSection>

      {wrappedYear === null ? null : (
        <SettingsSection id="fun-year" title="Your year">
          <SettingsRow
            title={`Your ${wrappedYear} in SSHCode`}
            description="Your busiest days, your models and your biggest swarm."
            control={
              <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/wrapped" })}>
                Open
              </Button>
            }
          />
        </SettingsSection>
      )}

      <SettingsSection id="fun-experiments" title="Experiments">
        <DiscordModeSettingRow />
        <DiscordProfileSetting />
        <SettingsRow
          {...searchableSetting("casual-voice")}
          description="Rewrite replies in either layout, including steer replies."
          control={
            <Switch
              checked={settings.casualVoice}
              onCheckedChange={(checked) => updateSettings({ casualVoice: Boolean(checked) })}
              aria-label="Casual voice"
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

/** Discord's layout and look for the whole app. This device only. */
function DiscordModeSettingRow() {
  const [uiMode, setUiMode] = useUiMode();
  return (
    <SettingsRow
      {...searchableSetting("discord-mode")}
      description="Lay SSHCode out like Discord."
      control={
        <Switch
          checked={uiMode === "discord"}
          onCheckedChange={(checked) => setUiMode(checked ? "discord" : "default")}
          aria-label="Discord mode"
        />
      }
    />
  );
}

/** Who plays when a show is only tried. */
const TROUPE: ReadonlyArray<HarnessMascotId> = [
  "claude",
  "codex",
  "gemini",
  "grok",
  "muse",
  "deepseek",
  "mistral",
  "kimi",
  "opencode",
];

function ShowRow({ id, description }: { readonly id: ShowId; readonly description: string }) {
  const [enabled, setEnabled] = useShowPreference(id);
  const still = useMediaQuery(reducedMotionQuery);
  const dark = useResolvedTheme() === "dark";
  const setting = searchableSetting(id);
  return (
    <SettingsRow
      {...setting}
      description={description}
      control={
        <div className="flex items-center gap-3">
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={still}
            aria-label={`Play ${setting.title}`}
            onClick={() =>
              void playShow(id, id === "swarm-stampede" ? [...TROUPE, ...TROUPE] : TROUPE, dark)
            }
          >
            Play
          </Button>
          <Switch checked={enabled} onCheckedChange={setEnabled} aria-label={setting.title} />
        </div>
      }
    />
  );
}

const FOLLOW = "follow";

function PetChoice() {
  const [pet, setPet] = useChosenPet();
  return (
    <SettingsRow
      {...searchableSetting("pet-choice")}
      description="By default it changes with the program a chat runs in."
    >
      <RadioGroupPrimitive
        aria-label="Choose your pet"
        className="grid grid-cols-3 gap-1.5 pt-3 sm:grid-cols-5 lg:grid-cols-6"
        value={pet ?? FOLLOW}
        onValueChange={(value) =>
          setPet(HARNESS_MASCOT_IDS.find((candidate) => candidate === value) ?? null)
        }
      >
        <PetTile value={FOLLOW} name="Each chat’s own">
          {() => (
            <span className="flex h-12 items-center -space-x-1.5">
              {(["claude", "codex", "gemini"] as const).map((id) => (
                <HarnessMascot key={id} id={id} size={24} still />
              ))}
            </span>
          )}
        </PetTile>
        {HARNESS_MASCOT_IDS.map((id) => (
          <PetTile key={id} value={id} name={HARNESS_MASCOTS[id].name}>
            {(lively) => (
              <HarnessMascot id={id} size={48} still={!lively} state={lively ? "greet" : "idle"} />
            )}
          </PetTile>
        ))}
      </RadioGroupPrimitive>
    </SettingsRow>
  );
}

/** Wakes up under the pointer or the keyboard. */
function PetTile({
  value,
  name,
  children,
}: {
  readonly value: string;
  readonly name: string;
  readonly children: (lively: boolean) => ReactNode;
}) {
  const [lively, setLively] = useState(false);
  return (
    <RadioPrimitive.Root
      value={value}
      className="flex min-w-0 cursor-pointer flex-col items-center gap-1 rounded-lg px-1 py-2 text-muted-foreground outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-1 data-checked:ring-inset data-checked:ring-primary focus-visible:data-checked:ring-2"
      onPointerEnter={() => setLively(true)}
      onPointerLeave={() => setLively(false)}
      onFocus={() => setLively(true)}
      onBlur={() => setLively(false)}
    >
      {children(lively)}
      <span className="max-w-full truncate text-xs">{name}</span>
    </RadioPrimitive.Root>
  );
}
