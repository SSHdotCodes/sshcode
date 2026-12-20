import { describe, expect, it } from "vite-plus/test";

import { composerAttachmentMenuActions } from "./composerAttachmentMenu";

const NONE = {
  supportsFiles: false,
  schedule: false,
  manageScheduled: false,
  camera: false,
  agents: false,
} as const;

describe("composerAttachmentMenuActions", () => {
  it("puts Scheduled Messages… right after Schedule Message…", () => {
    const actions = composerAttachmentMenuActions({
      supportsFiles: true,
      schedule: true,
      manageScheduled: true,
      camera: true,
      agents: true,
      subagentsEnabled: true,
    });
    expect(actions.map((action) => action.title)).toEqual([
      "Photo Library",
      "Schedule Message…",
      "Scheduled Messages…",
      "Take Photo",
      "Choose Files",
      "Agents",
      "Subagents On",
    ]);
  });

  it("keeps Scheduled Messages… usable when this server cannot schedule a message", () => {
    const actions = composerAttachmentMenuActions({
      ...NONE,
      schedule: true,
      scheduleUnavailableReason: "Update the server",
      manageScheduled: true,
    });
    expect(actions.map((action) => [action.id, action.attributes?.disabled ?? false])).toEqual([
      ["photos", false],
      ["schedule", true],
      ["scheduled", false],
    ]);
  });

  it("leaves out items without a handler and shows the subagents switch's state", () => {
    expect(composerAttachmentMenuActions(NONE).map((action) => action.id)).toEqual(["photos"]);
    const off = composerAttachmentMenuActions({ ...NONE, subagentsEnabled: false }).at(-1);
    expect(off).toMatchObject({ id: "subagents", title: "Subagents Off", state: "off" });
  });
});
