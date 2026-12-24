import { handoffBriefPatch, handoffBriefWriter } from "@t3tools/client-runtime/state/chat-dividers";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

/**
 * Who writes the brief for a pending handoff, changeable before the send. The
 * choice is the environment setting, so it holds for every later switch too.
 */
export function HandoffBriefMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly leaving: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
  };
}) {
  const navigate = useNavigate();
  const enabled = useEnvironmentSettings(props.environmentId, (s) => s.handoffBriefEnabled);
  const chosen = useEnvironmentSettings(props.environmentId, (s) => s.handoffBriefModelSelection);
  const updateSettings = useUpdateEnvironmentSettings(props.environmentId);
  const writer = handoffBriefWriter(
    { handoffBriefEnabled: enabled, handoffBriefModelSelection: chosen },
    props.leaving,
    props.providers,
  );

  return (
    <Menu>
      <MenuTrigger aria-label="Who writes the handoff brief" className="min-w-0" variant="inline">
        <span className="truncate">{writer.label}</span>
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="center" className="min-w-56">
        <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
          Brief for the next model
        </div>
        <MenuRadioGroup
          value={writer.choice}
          onValueChange={(next) => {
            const choice = writer.choices.find(({ id }) => id === next);
            if (choice && next !== writer.choice) void updateSettings(handoffBriefPatch(choice.id));
          }}
        >
          {writer.choices.map(({ id, label }) => (
            <MenuRadioItem key={id} value={id}>
              {label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            if (!enabled) void updateSettings({ handoffBriefEnabled: true });
            void navigate({ to: "/settings/general", hash: "handoff-brief-writer" });
          }}
        >
          Choose a writer model…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
