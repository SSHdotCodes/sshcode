import type { ComponentProps } from "react";
import type { SymbolView } from "../../../../components/AppSymbol";
import { chatRowDetailsFor, type ChatRowDetailId } from "@t3tools/client-runtime/chat-row-details";

import { useChatRowDetails, useChatRowLook } from "../../../threads/useNewChatDashboard";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

const ICONS: Partial<Record<ChatRowDetailId, ComponentProps<typeof SymbolView>["name"]>> = {
  picture: "photo",
  preview: "text.bubble",
  computer: "desktopcomputer",
  pullRequest: "arrow.triangle.pull",
  agent: "sparkles",
};

const PHONE_DETAILS = chatRowDetailsFor("phone");

/** How the chat list rows look, and which details they show, on this phone. */
export function ChatRowsAppearanceSection() {
  const [shown, setShown] = useChatRowDetails();
  const [rowLook, setRowLook] = useChatRowLook();
  return (
    <SettingsSection title="Chat rows" footer="What each row in the chat list shows on this phone.">
      <SettingsSwitchRow
        icon="paintpalette"
        label="Chat backgrounds"
        subtitle="Working chats glow softly in the list and the open chat shows its own effect."
        value={rowLook !== "classic"}
        onValueChange={(on) => setRowLook(on ? "bold" : "classic")}
      />
      {PHONE_DETAILS.map((detail) => (
        <SettingsSwitchRow
          key={detail.id}
          icon={ICONS[detail.id] ?? "circle"}
          label={detail.label}
          value={shown[detail.id]}
          onValueChange={(value) => setShown(detail.id, value)}
        />
      ))}
    </SettingsSection>
  );
}
