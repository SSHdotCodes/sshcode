import { MAC_ONLY_SETTINGS } from "@t3tools/client-runtime/mac-only-settings";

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
  | "mac-only"
  | "about";

/** When a row exists; rows without one always render. */
export type SettingsIndexEntryCondition = "project" | "cloud" | "ios" | "iphone" | "mac-list";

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
          "Discord mode",
          "code and diffs",
          "word break",
          "word wrap",
          "terminal font",
          "bedside screen",
          "new chat dashboard",
          "casual voice",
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
          "steer",
          "queue",
          "follow-up messages",
          "folders",
          "group by project",
          "settle merged chats",
        ],
      },
      {
        id: "notifications",
        label: "Notifications",
        keywords: ["push", "alerts", "Live Activity", "agent activity", "lock screen"],
        only: "cloud",
      },
      {
        id: "keyboard",
        label: "Keyboard",
        keywords: [
          "typos",
          "autocorrect",
          "send shortcut",
          "hardware keyboard",
          "typing",
          "return key",
          "new line",
        ],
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
        keywords: ["usage rings", "limit rings", "combine rings", "status"],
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
        keywords: [
          "sign in",
          "login",
          "sign out",
          "Claude",
          "Codex",
          "Cursor",
          "add account",
          "API keys",
          "ChatGPT",
          "Gemini",
          "Grok",
        ],
      },
      {
        id: "model-rankings",
        label: "Model family rankings",
        keywords: ["models", "grades"],
      },
      { id: "tools", label: "Tools", keywords: ["MCP", "SSHCode tools"] },
      { id: "skills", label: "Skills", keywords: ["library", "add skill"] },
      {
        id: "computer-use",
        label: "Computer use",
        keywords: ["computer control", "driver", "OS permissions", "blocked apps"],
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
        keywords: ["sign in", "login", "T3 Connect"],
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
          "QR code",
          "Tailscale",
          "computers",
          "machines",
          "link chats",
          "linked computers",
          "accept chat moves",
          "guests",
          "sharing",
          "encryption",
          "connection doctor",
          "owner access",
          "routing",
        ],
      },
      {
        id: "maintenance",
        label: "Maintenance",
        keywords: [
          "sleep",
          "keep awake",
          "background compaction",
          "keep idle Claude chats warm",
          "pick the account for new chats",
          "provider updates",
          "provider incidents",
          "continue after restart",
          "manage environments",
          "server updates",
          "long chats",
          "restart",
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
          "Git",
          "GitHub",
          "branch naming",
          "pull requests",
          "agent credits",
          "default branch",
          "automatically pull",
          "start from origin",
          "worktrees",
          "branch prefix",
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
        id: "mac-only",
        label: "Set on the Mac",
        keywords: MAC_ONLY_SETTINGS.flatMap(({ page, settings }) => [page, ...settings]),
        only: "mac-list",
      },
      {
        id: "about",
        label: "About SSHCode",
        keywords: [
          "version",
          "licenses",
          "legal",
          "privacy policy",
          "diagnostics",
          "storage",
          "cache",
          "clear downloads",
          "search index",
        ],
      },
    ],
  },
];

export interface SettingsIndexAvailability {
  readonly hasProject: boolean;
  readonly hasCloud: boolean;
  readonly isIos: boolean;
  readonly isPad: boolean;
  /** This app has the page that says where the Mac keeps its other settings. */
  readonly listsMacSettings?: boolean;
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
    case "mac-list":
      return availability.listsMacSettings === true;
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

/**
 * What a search found inside a row's page, as its second line: "Link chats, linked
 * computers". Undefined when the row's own name already says why it matched.
 */
export function settingsSearchMatch(query: string, entry: SettingsIndexEntry): string | undefined {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return undefined;
  const tokens = normalizedQuery.split(" ");
  const label = normalizeSearchText(entry.label);
  if (tokens.every((token) => label.includes(token))) return undefined;
  const has = (count: (hits: number) => boolean) =>
    entry.keywords.filter((keyword) => {
      const text = normalizeSearchText(keyword);
      return count(tokens.filter((token) => text.includes(token)).length);
    });
  const whole = has((hits) => hits === tokens.length);
  const found = (whole.length > 0 ? whole : has((hits) => hits > 0)).slice(0, 3).join(", ");
  return found.length === 0 ? undefined : found[0]!.toUpperCase() + found.slice(1);
}

function formatList(labels: ReadonlyArray<string>): string {
  const [first, second] = labels;
  if (first === undefined) return "";
  if (second === undefined) return first;
  if (labels.length <= 3) return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `${first}, ${second} and ${labels.length - 2} more`;
}

/**
 * One line naming the computers whose settings change here, unlike the phone's own: the
 * connected ones the filter selects, narrowed to a project when one is picked.
 */
export function describeSettingsReach(input: {
  readonly environmentLabels: ReadonlyArray<string>;
  readonly projectLabel: string | null;
}): string {
  if (input.environmentLabels.length === 0) return "No computer connected";
  const machines = formatList(input.environmentLabels);
  return input.projectLabel === null
    ? `Computer settings are saved on ${machines}`
    : `Computer settings are saved for ${input.projectLabel} on ${machines}`;
}
