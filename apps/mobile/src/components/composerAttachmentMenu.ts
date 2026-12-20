import type { MenuAction } from "@react-native-menu/menu";

/** The composer's + menu, in order. Absent handlers leave their item out. */
export function composerAttachmentMenuActions(input: {
  readonly supportsFiles: boolean;
  readonly schedule: boolean;
  readonly scheduleUnavailableReason?: string | null;
  /** Opens Settings › Scheduled tasks, like the Mac's "Scheduled messages…". */
  readonly manageScheduled: boolean;
  readonly camera: boolean;
  readonly agents: boolean;
  /** Absent hides the switch; otherwise whether subagents are on for this chat. */
  readonly subagentsEnabled?: boolean | null;
}): MenuAction[] {
  return [
    { id: "photos", title: "Photo Library", image: "photo" },
    ...(input.schedule
      ? [
          {
            id: "schedule",
            title: input.scheduleUnavailableReason
              ? "Schedule Message (Update Server)"
              : "Schedule Message…",
            image: "calendar.badge.clock",
            attributes: { disabled: input.scheduleUnavailableReason != null },
          },
        ]
      : []),
    ...(input.manageScheduled
      ? [{ id: "scheduled", title: "Scheduled Messages…", image: "list.bullet.rectangle" }]
      : []),
    ...(input.camera ? [{ id: "camera", title: "Take Photo", image: "camera" }] : []),
    ...(input.supportsFiles ? [{ id: "files", title: "Choose Files", image: "folder" }] : []),
    ...(input.agents ? [{ id: "agents", title: "Agents", image: "person.3" }] : []),
    ...(input.subagentsEnabled === undefined || input.subagentsEnabled === null
      ? []
      : [
          {
            id: "subagents",
            title: input.subagentsEnabled ? "Subagents On" : "Subagents Off",
            image: "person.2",
            state: input.subagentsEnabled ? ("on" as const) : ("off" as const),
          },
        ]),
  ];
}
