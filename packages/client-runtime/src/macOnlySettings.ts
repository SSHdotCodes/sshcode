/**
 * Settings the phone can't change, under the Mac's Settings page that holds each.
 * The phone lists them so a search there still says where to go.
 */
export const MAC_ONLY_SETTINGS: ReadonlyArray<{
  readonly page: string;
  readonly settings: ReadonlyArray<string>;
}> = [
  { page: "Project", settings: ["Actions"] },
  {
    page: "General",
    settings: [
      "Text generation model",
      "Handoff brief writer",
      "Ask a decision model",
      "Background activity",
      "Add project starts in",
      "Update track",
    ],
  },
  { page: "Keybindings", settings: ["Keybindings"] },
  {
    page: "Providers",
    settings: ["Providers", "Usage providers", "Cursor account usage", "Health check interval"],
  },
  {
    page: "Connections",
    settings: [
      "Computer icon",
      "Network access",
      "Tailscale HTTPS",
      "T3 Connect",
      "Hold webhooks while offline",
      "Publish agent activity",
      "Load balancing",
    ],
  },
  {
    page: "Storage",
    settings: ["Worktree cleanup", "Worktree location", "Artifacts and logs"],
  },
  {
    page: "Source control",
    settings: [
      "Default merge method",
      "Git fetch interval",
      "GitHub accounts and token",
      "Source control writing style",
      "Follow change request templates",
      "Source control writer model",
      "Review guide model",
      "Review guide instructions",
    ],
  },
  {
    page: "Browser & devices",
    settings: ["Device hosts", "Agent device access", "Simulator support", "Browser profiles"],
  },
  { page: "SnapShots", settings: ["SnapShots"] },
];
