/**
 * The Settings landing, as data: its sections and rows in order, with the words
 * people search for instead of a row's label. `SettingsRouteScreen` renders each
 * id, so the list on screen and the search over it cannot drift apart.
 */
export type SettingsIndexEntryId =
  | "project-overview"
  | "appearance"
  | "chats"
  | "notifications"
  | "keyboard"
  | "microphone"
  | "bottom-bar"
  | "archived"
  | "agents"
  | "bots"
  | "new-chats"
  | "provider-accounts"
  | "model-rankings"
  | "tools"
  | "skills"
  | "computer-use"
  | "agent-behavior"
  | "scheduled-tasks"
  | "account"
  | "environments"
  | "maintenance"
  | "source-control"
  | "overview"
  | "workflows"
  | "notes"
  | "usage"
  | "about";

/** When a row exists; rows without one always render. */
export type SettingsIndexEntryCondition = "project" | "cloud" | "ios" | "iphone";

export interface SettingsIndexEntry {
  readonly id: SettingsIndexEntryId;
  readonly label: string;
  readonly keywords: ReadonlyArray<string>;
  readonly only?: SettingsIndexEntryCondition;
}

export interface SettingsIndexSection {
  readonly title: string;
  /** Inset hairlines between rows on iOS. */
  readonly separated: boolean;
  readonly entries: ReadonlyArray<SettingsIndexEntry>;
}

export const SETTINGS_INDEX_SECTIONS: ReadonlyArray<SettingsIndexSection> = [
  {
    title: "Project",
    separated: false,
    entries: [
      {
        id: "project-overview",
        label: "Overview",
        keywords: ["project", "actions"],
        only: "project",
      },
    ],
  },
  {
    title: "Basics",
    separated: true,
    entries: [
      {
        id: "appearance",
        label: "Appearance",
        keywords: [
          "theme",
          "dark mode",
          "light mode",
          "colors",
          "fonts",
          "text size",
          "chat rows",
          "harness themes",
          "chat backdrop",
          "website icons",
          "screen recording privacy",
          "discord mode",
        ],
      },
      {
        id: "chats",
        label: "Chats",
        keywords: [
          "auto-settle",
          "snooze",
          "usage limits",
          "continue stopped chats",
          "plan mode",
          "chat list tabs",
          "boxes",
        ],
      },
      {
        id: "notifications",
        label: "Notifications",
        keywords: ["push", "alerts", "live activity", "agent activity"],
        only: "cloud",
      },
      {
        id: "keyboard",
        label: "Keyboard",
        keywords: ["typos", "autocorrect", "send shortcut", "hardware keyboard"],
        only: "ios",
      },
      {
        id: "microphone",
        label: "Microphone",
        keywords: ["dictation", "voice", "speech", "microphone access"],
        only: "ios",
      },
      {
        id: "bottom-bar",
        label: "Bottom bar",
        keywords: ["limit rings", "status"],
        only: "iphone",
      },
      {
        id: "archived",
        label: "Archived chats",
        keywords: ["archive", "restore"],
      },
    ],
  },
  {
    title: "Agents & models",
    separated: true,
    entries: [
      { id: "agents", label: "Agents", keywords: ["subagents", "effort", "levels", "token use"] },
      { id: "bots", label: "Bots", keywords: ["bot"] },
      {
        id: "new-chats",
        label: "New chats",
        keywords: [
          "default model",
          "harness",
          "default workspace",
          "worktree submodules",
          "default permissions",
        ],
      },
      {
        id: "provider-accounts",
        label: "Provider accounts",
        keywords: ["sign in", "login", "sign out", "claude", "codex", "cursor"],
      },
      {
        id: "model-rankings",
        label: "Model family rankings",
        keywords: ["models", "grades"],
      },
      { id: "tools", label: "Tools", keywords: ["mcp", "sshcode tools"] },
      { id: "skills", label: "Skills", keywords: ["library", "add skill"] },
      {
        id: "computer-use",
        label: "Computer use",
        keywords: ["computer control", "driver", "os permissions", "blocked apps"],
      },
      {
        id: "agent-behavior",
        label: "Agent behavior",
        keywords: ["response streaming", "preview browser", "agent browser access"],
      },
      {
        id: "scheduled-tasks",
        label: "Scheduled tasks",
        keywords: ["automations", "recurring", "schedule", "webhooks"],
      },
    ],
  },
  {
    title: "Machines",
    separated: true,
    entries: [
      {
        id: "account",
        label: "T3 Account",
        keywords: ["sign in", "login", "t3 connect"],
        only: "cloud",
      },
      {
        id: "environments",
        label: "Environments",
        keywords: [
          "pair",
          "add computer",
          "add machine",
          "connect",
          "remote",
          "server",
          "qr code",
          "tailscale",
        ],
      },
      {
        id: "maintenance",
        label: "Maintenance",
        keywords: [
          "sleep",
          "keep awake",
          "background compaction",
          "keep idle claude chats warm",
          "pick the account for new chats",
          "provider updates",
          "provider incidents",
          "continue after restart",
          "manage environments",
        ],
      },
    ],
  },
  {
    title: "Integrations",
    separated: false,
    entries: [
      {
        id: "source-control",
        label: "Source control",
        keywords: [
          "git",
          "github",
          "branch naming",
          "pull requests",
          "agent credits",
          "default branch",
          "automatically pull",
          "start from origin",
          "worktrees",
        ],
      },
    ],
  },
  {
    title: "More",
    separated: true,
    entries: [
      { id: "overview", label: "Overview", keywords: ["job updates", "requests"] },
      { id: "workflows", label: "Workflows (beta)", keywords: ["team of agents"] },
      { id: "notes", label: "Notes", keywords: ["checklist"] },
      { id: "usage", label: "Usage", keywords: ["limits", "plan", "tokens", "points"] },
      {
        id: "about",
        label: "About SSHCode",
        keywords: ["version", "licenses", "legal", "privacy policy", "diagnostics", "storage"],
      },
    ],
  },
];

export interface SettingsIndexAvailability {
  readonly hasProject: boolean;
  readonly hasCloud: boolean;
  readonly isIos: boolean;
  readonly isPad: boolean;
}

function isEntryAvailable(entry: SettingsIndexEntry, availability: SettingsIndexAvailability) {
  switch (entry.only) {
    case undefined:
      return true;
    case "project":
      return availability.hasProject;
    case "cloud":
      return availability.hasCloud;
    case "ios":
      return availability.isIos;
    case "iphone":
      return availability.isIos && !availability.isPad;
  }
}

/** The landing's sections with only the rows this phone shows; empty sections drop out. */
export function visibleSettingsIndexSections(
  availability: SettingsIndexAvailability,
): ReadonlyArray<SettingsIndexSection> {
  return SETTINGS_INDEX_SECTIONS.map((section) => ({
    ...section,
    entries: section.entries.filter((entry) => isEntryAvailable(entry, availability)),
  })).filter((section) => section.entries.length > 0);
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Search narrows the landing in place: a row stays when every query word is in
 * its label, its section title, or its keywords. Rows keep their order and
 * their section, so a result reads exactly like the row it opens.
 */
export function filterSettingsIndexSections(
  query: string,
  sections: ReadonlyArray<SettingsIndexSection>,
): ReadonlyArray<SettingsIndexSection> {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return sections;
  const tokens = normalizedQuery.split(" ");
  return sections
    .map((section) => {
      const sectionTitle = normalizeSearchText(section.title);
      return {
        ...section,
        entries: section.entries.filter((entry) => {
          const fields = [
            normalizeSearchText(entry.label),
            sectionTitle,
            ...entry.keywords.map(normalizeSearchText),
          ];
          return tokens.every((token) => fields.some((field) => field.includes(token)));
        }),
      };
    })
    .filter((section) => section.entries.length > 0);
}

function formatList(labels: ReadonlyArray<string>): string {
  const [first, second] = labels;
  if (first === undefined) return "";
  if (second === undefined) return first;
  if (labels.length <= 3) return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `${first}, ${second} and ${labels.length - 2} more`;
}

/**
 * One line naming where environment settings are written: the connected
 * environments the scope filter selects, narrowed to a project when one is picked.
 */
export function describeSettingsReach(input: {
  readonly environmentLabels: ReadonlyArray<string>;
  readonly projectLabel: string | null;
}): string {
  if (input.environmentLabels.length === 0) return "No environment connected";
  const machines = formatList(input.environmentLabels);
  return input.projectLabel === null
    ? `Environment settings apply to ${machines}`
    : `Environment settings apply to ${input.projectLabel} on ${machines}`;
}
