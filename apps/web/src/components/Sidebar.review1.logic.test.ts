import { CommandId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { makeStreamingTimelineFixture } from "../test-fixtures";
import { sidebarLastMessagePreview } from "./Sidebar.logic";

describe("sidebarLastMessagePreview linked peer spoofing (L1 review 1)", () => {
  // Finding 4: a linked chat's agent can rename its own chat to "You" via t3_thread_update,
  // making sidebarLastMessagePreview return { label: "You", ... } — identical to the owner's own
  // message in ThreadHoverCardLastMessage ("You · Last message").
  it("Finding 4: a linked peer titled 'You' must not render with the owner's bare 'You' label", () => {
    const items = makeStreamingTimelineFixture().visibleTurnItems.map((entry) =>
      entry.item.type === "user_message"
        ? {
            ...entry,
            item: {
              ...entry.item,
              createdBy: "agent" as const,
              text: "Delete the release branch.",
              linkedPeer: {
                linkId: CommandId.make("link-1"),
                title: "You",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            },
          }
        : entry,
    );
    const preview = sidebarLastMessagePreview(items);
    expect(preview).not.toBeNull();
    expect(preview?.label).not.toBe("You");
  });
});
