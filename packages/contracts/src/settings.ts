import { ModelRankings } from "./modelRankings.ts";
import { ComputerUseSettings, DEFAULT_COMPUTER_USE_SETTINGS } from "./computerUse.ts";
import { AgentToolPolicy, DEFAULT_AGENT_TOOL_POLICY } from "./agentTools.ts";
import { SshDeviceHostConfigs } from "./device.ts";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  OmittedWhenNull,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { AnnouncedReset } from "./providerUsageLimits.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { EnvironmentMachineKind, ThreadEnvMode, WorktreeSubmodules } from "./environment.ts";
import { KeybindingShortcut } from "./keybindings.ts";
import {
  CustomModelSetting,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  ProviderOptionSelections,
} from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { Bot, BotsSettings } from "./bots.ts";
import { ProjectScript, type ProjectMutation } from "./project.ts";
import { DEFAULT_RUNTIME_MODE, RuntimeMode } from "./providerPolicy.ts";
import { BrowserProfile, BrowserProfileId, DEFAULT_BROWSER_PROFILE_ID } from "./browserProfile.ts";
import {
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
  PreviewAppearancePreference,
  PreviewViewportSetting,
  PreviewZoomFactor,
} from "./preview.ts";
import {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderDriverKind,
  SharedKeyId,
} from "./providerInstance.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";

// ── Client Settings (local-only) ───────────────────────────────
import {
  DisabledSkills,
  DisabledSkillsProjectOverride,
  McpServerConfig,
  McpServerName,
  validMcpServerNames,
  McpServerProjectOverrides,
  McpServers,
} from "./mcpServers.ts";

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const DiffLayout = Schema.Literals(["stacked", "split"]);
export type DiffLayout = typeof DiffLayout.Type;
const DEFAULT_DIFF_LAYOUT: DiffLayout = "stacked";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
// Not exported: mobile was the last consumer of the value itself; the
// wire field keeps its decoding default below.
const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_HEAVY_SLOTS = 1;
export const MAX_HEAVY_SLOTS = 8;
export const HeavySlots = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_HEAVY_SLOTS, maximum: MAX_HEAVY_SLOTS }),
);
export type HeavySlots = typeof HeavySlots.Type;
// A missing field from an older server meant two. Current servers send their machine default.
const DEFAULT_HEAVY_SLOTS: HeavySlots = 2;

export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;
export const MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 1;
export const MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 90;
export const SidebarAutoSettleAfterDays = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    maximum: MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  }),
);
export type SidebarAutoSettleAfterDays = typeof SidebarAutoSettleAfterDays.Type;
const DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS: SidebarAutoSettleAfterDays = 3;
export const MIN_GLASS_OPACITY = 40;
export const MAX_GLASS_OPACITY = 100;
export const GlassOpacity = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_GLASS_OPACITY,
    maximum: MAX_GLASS_OPACITY,
  }),
);
export type GlassOpacity = typeof GlassOpacity.Type;
const DEFAULT_GLASS_OPACITY: GlassOpacity = 80;

export const MIN_APPEARANCE_CONTRAST = 50;
export const MAX_APPEARANCE_CONTRAST = 200;
export const AppearanceContrast = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_APPEARANCE_CONTRAST, maximum: MAX_APPEARANCE_CONTRAST }),
);
export type AppearanceContrast = typeof AppearanceContrast.Type;
const DEFAULT_APPEARANCE_CONTRAST: AppearanceContrast = 100;
export const MIN_PANEL_ANIMATION_DURATION_MS = 0;
export const MAX_PANEL_ANIMATION_DURATION_MS = 400;
export const PanelAnimationDurationMs = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_PANEL_ANIMATION_DURATION_MS,
    maximum: MAX_PANEL_ANIMATION_DURATION_MS,
  }),
);
export type PanelAnimationDurationMs = typeof PanelAnimationDurationMs.Type;
const DEFAULT_PANEL_ANIMATION_DURATION_MS: PanelAnimationDurationMs = 175;
/**
 * Font size preferences, in CSS pixels. The ranges are deliberately narrow:
 * the interface size scales every rem-based dimension in the app, so the
 * bounds keep layouts intact rather than offering unusable extremes.
 */
export const MIN_INTERFACE_FONT_SIZE = 12;
export const MAX_INTERFACE_FONT_SIZE = 20;
export const InterfaceFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_INTERFACE_FONT_SIZE, maximum: MAX_INTERFACE_FONT_SIZE }),
);
export type InterfaceFontSize = typeof InterfaceFontSize.Type;
export const DEFAULT_INTERFACE_FONT_SIZE: InterfaceFontSize = 16;

export const MIN_PROMPT_FONT_SIZE = 12;
export const MAX_PROMPT_FONT_SIZE = 20;
export const PromptFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_PROMPT_FONT_SIZE, maximum: MAX_PROMPT_FONT_SIZE }),
);
export type PromptFontSize = typeof PromptFontSize.Type;
export const DEFAULT_PROMPT_FONT_SIZE: PromptFontSize = 14;

export const MIN_CODE_FONT_SIZE = 10;
export const MAX_CODE_FONT_SIZE = 18;
export const CodeFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_CODE_FONT_SIZE, maximum: MAX_CODE_FONT_SIZE }),
);
export type CodeFontSize = typeof CodeFontSize.Type;
export const DEFAULT_CODE_FONT_SIZE: CodeFontSize = 13;

export const MIN_TERMINAL_FONT_SIZE = 8;
export const MAX_TERMINAL_FONT_SIZE = 20;
export const TerminalFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_TERMINAL_FONT_SIZE, maximum: MAX_TERMINAL_FONT_SIZE }),
);
export type TerminalFontSize = typeof TerminalFontSize.Type;
const DEFAULT_TERMINAL_FONT_SIZE: TerminalFontSize = 12;

export const EnvironmentIdentificationMode = Schema.Literals(["artwork", "pill", "none"]);
export type EnvironmentIdentificationMode = typeof EnvironmentIdentificationMode.Type;
export const DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE: EnvironmentIdentificationMode = "artwork";

export const SnapShotKeyChord = KeybindingShortcut.check(
  Schema.makeFilter(
    (shortcut) =>
      shortcut.metaKey ||
      shortcut.ctrlKey ||
      shortcut.shiftKey ||
      shortcut.altKey ||
      shortcut.modKey ||
      "Snapshot shortcut requires a modifier.",
  ),
);
export type SnapShotKeyChord = typeof SnapShotKeyChord.Type;
export const SNAP_SHOT_MODIFIERS = ["shift", "meta", "control", "alt"] as const;
export const SnapShotModifier = Schema.Literals(SNAP_SHOT_MODIFIERS);
export type SnapShotModifier = typeof SnapShotModifier.Type;
export const SnapShotShortcut = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("both-shift-keys") }),
  Schema.Struct({ kind: Schema.Literal("modifier-pair"), modifier: SnapShotModifier }),
  SnapShotKeyChord,
]);
export type SnapShotShortcut = typeof SnapShotShortcut.Type;
export const SnapShotSound = Schema.Literals(["soft-pop", "camera-shutter"]);
export type SnapShotSound = typeof SnapShotSound.Type;
const DEFAULT_SNAP_SHOT_SOUND: SnapShotSound = "soft-pop";

export type SnapShotModifierPairShortcut = Extract<SnapShotShortcut, { readonly kind: string }>;

export function isModifierPairShortcut(
  shortcut: SnapShotShortcut,
): shortcut is SnapShotModifierPairShortcut {
  return "kind" in shortcut;
}

export function snapShotShortcutModifierPair(
  shortcut: SnapShotModifierPairShortcut,
): SnapShotModifier {
  return shortcut.kind === "both-shift-keys" ? "shift" : shortcut.modifier;
}

const APPLE_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Command",
  control: "Control",
  alt: "Option",
};
const OTHER_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Super",
  control: "Ctrl",
  alt: "Alt",
};

export function snapShotModifierPairLabel(modifier: SnapShotModifier, apple: boolean): string {
  const label = (apple ? APPLE_MODIFIER_LABELS : OTHER_MODIFIER_LABELS)[modifier];
  return `${label} + ${label}`;
}
const DEFAULT_SNAP_SHOT_SHORTCUT: SnapShotShortcut = {
  kind: "both-shift-keys",
};

export const NotificationMode = Schema.Literals([
  "off",
  "notifications",
  "sound",
  "notifications-and-sound",
]);
export type NotificationMode = typeof NotificationMode.Type;

/** Which chat events play the notification sound: only ones that need the user, or finished turns too. */
export const NotificationSoundEvents = Schema.Literals(["needs-you", "all"]);
export type NotificationSoundEvents = typeof NotificationSoundEvents.Type;

export const QuitConfirmationMode = Schema.Literals(["direct", "hold", "double-click"]);
export type QuitConfirmationMode = typeof QuitConfirmationMode.Type;
const DEFAULT_QUIT_CONFIRMATION_MODE: QuitConfirmationMode = "hold";

const LegacyConfirmQuit = Schema.Boolean.pipe(
  Schema.decodeTo(
    QuitConfirmationMode,
    SchemaTransformation.transform({
      decode: (confirmQuit): QuitConfirmationMode => (confirmQuit ? "hold" : "direct"),
      encode: (mode) => mode === "hold",
    }),
  ),
);

const QuitConfirmationModeSetting = Schema.Union([QuitConfirmationMode, LegacyConfirmQuit]);

/**
 * A user-chosen font family (a single name or a comma-separated list). Empty
 * means "use the app default"; clients compose their own fallback stacks.
 */
export const FontFamilyPreference = Schema.String.check(Schema.isMaxLength(200));
export type FontFamilyPreference = typeof FontFamilyPreference.Type;

/**
 * The environment's theme, set with `sshcode theme set <id>`. Each client applies
 * it once per value — live when connected, on its next connect otherwise — so
 * setting it switches every client, while a theme a user picks in Settings
 * afterwards sticks until the next set. Empty means "no environment theme",
 * which is also how it is cleared.
 */
export const DefaultThemePreference = Schema.String.check(Schema.isMaxLength(64));
// Deliberately absent from ServerSettingsPatch: `sshcode theme set` checks that an
// id is syntactically valid and actually resolvable, and a generic RPC patch
// would let a client write a theme no client can resolve, bypassing both.
export type DefaultThemePreference = typeof DefaultThemePreference.Type;

/**
 * Defaults for the in-app preview browser, applied whenever a tab is opened
 * without an explicit viewport/zoom/appearance — by the user opening a browser
 * tab, or by an agent calling `preview_open` with no size. Recording quality is
 * client-local for the same reason: the Chromium guest being captured belongs
 * to the desktop app.
 */
export const DEFAULT_BROWSER_VIEWPORT: PreviewViewportSetting = FILL_PREVIEW_VIEWPORT;
export const DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW = true;
export const BROWSER_RECORDING_FRAME_RATES = [30, 60] as const;
export const BrowserRecordingFrameRate = Schema.Literals(BROWSER_RECORDING_FRAME_RATES);
export type BrowserRecordingFrameRate = typeof BrowserRecordingFrameRate.Type;
export const DEFAULT_BROWSER_RECORDING_FRAME_RATE: BrowserRecordingFrameRate = 30;
/**
 * Where a clicked link goes: the OS default browser, or a tab in the in-app
 * browser beside the thread. "system" is the default because that is what
 * every link did before the setting existed.
 */
export const BrowserLinkTarget = Schema.Literals(["system", "app"]);
export type BrowserLinkTarget = typeof BrowserLinkTarget.Type;
export const DEFAULT_BROWSER_LINK_TARGET: BrowserLinkTarget = "system";

export const LoadBalancingWeights = Schema.Record(
  TrimmedNonEmptyString,
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
);

export const DiffColorScheme = Schema.Literals(["red-green", "blue-orange"]);

/** Maximum width of the chat timeline and composer on wide screens. */
export const ChatWidth = Schema.Literals(["comfortable", "wide", "full"]);
export type ChatWidth = typeof ChatWidth.Type;

/**
 * Chat list rows: "classic" turns chat backgrounds off. "bold" and "quiet" both mean on (one calm
 * look since 12-10; the two names stay so stored settings keep decoding).
 */
export const ChatRowLook = Schema.Literals(["bold", "quiet", "classic"]);
export type ChatRowLook = typeof ChatRowLook.Type;

/** Preferences shared by clients connected to the same environment. */
export const ModelFavorite = Schema.Struct({
  // The historical field name is retained; default instance ids also decode old provider-kind favorites.
  provider: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export const ModelFavorites = Schema.Array(ModelFavorite);
export const ProviderModelPreferences = Schema.Record(
  ProviderInstanceId,
  Schema.Struct({
    hiddenModels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  }),
);
export type ModelPreferences = {
  readonly favorites: typeof ModelFavorites.Type;
  readonly providerModelPreferences: typeof ProviderModelPreferences.Type;
};

/**
 * Whether link and site icons load from the network (Google's favicon service and
 * sites' own icons) until a device chooses. Off shows a local letter tile. The
 * public SSHCode branch sets this to false; it is the only line that differs.
 */
export const WEBSITE_ICONS_DEFAULT = false;

export const ClientSettingsSchema = Schema.Struct({
  // This device's own Auto switch: what old servers use, and the seed for a new server's
  // `autoModelEnabled`. Servers that hold the switch win once set.
  autoModelEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  notificationMode: NotificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("off" as const)),
  ),
  // A ping is for a chat that waits on the user; finished turns stay quiet unless asked.
  notificationSoundEvents: NotificationSoundEvents.pipe(
    Schema.withDecodingDefault(Effect.succeed("needs-you" as const)),
  ),
  inAppNotificationsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // macOS desktop: an item in the menu bar with chats that need the user, chats working and limits.
  menuBarStatusEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Desktop app: hold the computer awake while agents work on it.
  keepAwakeWhileWorking: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffColorScheme: DiffColorScheme.pipe(
    Schema.withDecodingDefault(Effect.succeed("red-green" as const)),
  ),
  chatWidth: ChatWidth.pipe(Schema.withDecodingDefault(Effect.succeed("comfortable" as const))),
  // Upstream's quieter design (true black dark mode, dimmer read chats). Off keeps SSHCode's look.
  redesignEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  screenRecordingPrivacy: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // The horizon backdrop and activity/usage cards on an empty new chat.
  newChatDashboardEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  chatBackdropEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  websiteIconsEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(WEBSITE_ICONS_DEFAULT)),
  ),
  // A collapsed desktop sidebar slides out while the pointer rests on the window's left edge.
  sidebarPeekEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  chatRowLook: ChatRowLook.pipe(Schema.withDecodingDefault(Effect.succeed("bold" as const))),
  // Details hidden from sidebar chat rows (ids from @t3tools/client-runtime/chat-row-details).
  hiddenChatRowDetails: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  loadBalancingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  loadBalancingWeights: LoadBalancingWeights.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  appearanceContrast: AppearanceContrast.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_APPEARANCE_CONTRAST)),
  ),
  // Calm native panel motion by default; users can dial it to 0 ms in Settings -> Motion
  // and prefers-reduced-motion always makes panel changes instant.
  panelAnimationDurationMs: PanelAnimationDurationMs.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PANEL_ANIMATION_DURATION_MS)),
  ),
  browserDefaultViewport: PreviewViewportSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_VIEWPORT)),
  ),
  browserDefaultZoomFactor: PreviewZoomFactor.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_ZOOM_FACTOR)),
  ),
  browserDefaultAppearance: PreviewAppearancePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_APPEARANCE)),
  ),
  browserRecordingFrameRate: BrowserRecordingFrameRate.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_RECORDING_FRAME_RATE)),
  ),
  browserRecordingShowKeyPresses: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  browserRecordingShowMousePresses: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /**
   * Where links clicked in a thread (chat markdown, terminal output) open.
   * Only the desktop app has an in-app browser, so other clients ignore "app".
   */
  browserLinkTarget: BrowserLinkTarget.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_LINK_TARGET)),
  ),
  /**
   * Whether an agent using a preview pops the floating mini player into
   * view. Only applies when the agent didn't ask either way — an explicit
   * `open`/`show` on `preview_open` still wins, since that is the agent
   * deliberately showing or hiding its work.
   */
  browserAutoShowFloatingPreview: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW)),
  ),
  /**
   * User-created browser profiles. The built-in Default and Incognito profiles
   * are synthesized by `resolveBrowserProfiles`, not stored here, so they
   * cannot be renamed away or deleted.
   */
  browserProfiles: Schema.Array(BrowserProfile).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Profile new tabs open under. Falls back to Default if it no longer exists. */
  browserDefaultProfileId: BrowserProfileId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_PROFILE_ID)),
  ),
  // Desktop-only. Boolean values from older settings files decode to their
  // equivalent mode and encode back as the canonical string value.
  confirmQuit: QuitConfirmationModeSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_QUIT_CONFIRMATION_MODE)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  confirmThreadUnpin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  diffFilesCollapsed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffLayout: DiffLayout.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_LAYOUT))),
  environmentIdentificationMode: EnvironmentIdentificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE)),
  ),
  glassOpacity: GlassOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GLASS_OPACITY)),
  ),
  fontSizeInterface: InterfaceFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_INTERFACE_FONT_SIZE)),
  ),
  fontSizePrompt: PromptFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROMPT_FONT_SIZE)),
  ),
  fontSizeCode: CodeFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CODE_FONT_SIZE)),
  ),
  fontSizeTerminal: TerminalFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TERMINAL_FONT_SIZE)),
  ),
  fontFamilyCode: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilyComposer: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilySans: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilyTerminal: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // Grayscale `-webkit-font-smoothing: antialiased` (thinner strokes);
  // disabling restores the platform's heavier default. No effect off macOS.
  fontSmoothing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // When the first-run welcome wizard finished (or was skipped), as an ISO
  // timestamp. `null` alone does not mean "show the wizard" — every install
  // that predates this field decodes to `null` — so the gate also requires an
  // empty workspace before it treats the client as a fresh install.
  onboardingCompletedAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  persistComposerContextStrip: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  sharedPanelWidth: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Legacy client values retained for migration to the connected environment.
  favorites: ModelFavorites.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: ProviderModelPreferences.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  pullRequestMergeMethodOverrides: Schema.Record(
    TrimmedNonEmptyString,
    PullRequestMergeMethod,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /**
   * Whether clicking a pull request link opens SSHCode's pull request view.
   * When false, pull request links open like any other link, so they reach
   * GitHub or the repository's other host.
   */
  pullRequestLinksOpenInApp: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Legacy plan mode. The composer's Build/Plan toggle was removed from the
  // default UI; this beta flag restores it (plus the /plan and /default slash
  // commands) for users who still rely on the old workflow.
  planModeEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Legacy context window meter. The composer hides it by default; users who
  // still want the old usage indicator can restore it from Settings.
  contextWindowMeterEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Desktop resting composer: scrolling an existing thread's conversation
  // settles the composer into its single-line layout. Losing focus never does.
  // Off by default in this fork, so the composer keeps one shape while reading.
  composerCollapseOnScroll: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Rich text is the default; users can opt out for literal Markdown editing.
  composerRichTextEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Fixes typos as you type with a small on-device model: letters only,
  // never capitals, punctuation or spacing. Undo with Backspace or a click.
  composerAutocorrectEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sendShortcut: Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("enter")),
  ),
  // Like Claude Code and Codex: a message sent mid-turn steers the agent.
  followUpBehavior: Schema.Literals(["queue", "steer"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("steer")),
  ),
  proactivePanelsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  showSkillsInSlashMenu: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Legacy sidebar (the original per-project tree). Deliberately a fresh key
  // (was `sidebarV2Enabled` + `sidebarV2ConfiguredByUser`): decoding drops the
  // old keys, so everyone, including prior beta opt-outs, resets to the new
  // default sidebar.
  legacySidebarEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Beta: working and monitoring threads fold into a Working shelf and return
  // to the top of the inbox once they need the user. The inbox then orders by
  // time, so manual placement there is ignored (and kept) while it is on.
  sidebarWorkingShelfEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  snapShotEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  snapShotIncludeAccessibility: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  snapShotShortcut: SnapShotShortcut.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SHORTCUT)),
  ),
  snapShotPlaySound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  snapShotSound: SnapShotSound.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SOUND)),
  ),
  snapShotFlash: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  snapShotAnimations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  wordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Off leaves every layout on the original wording, Discord mode included.
  casualVoice: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Beta: shows the Workflows section. Off keeps every surface as it was.
  workflowsBeta: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

// ── Server Settings (server-authoritative) ────────────────────

const UsageModelTokenPrice = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
);

/** USD per million tokens. Omitted cache rates use the input rate. */
export const UsageModelPriceOverride = Schema.Struct({
  inputCostPerMillionTokens: UsageModelTokenPrice,
  outputCostPerMillionTokens: UsageModelTokenPrice,
  cacheReadCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
  cacheWriteCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
});
export type UsageModelPriceOverride = typeof UsageModelPriceOverride.Type;

/** USD a month; zero for a plan that is free. */
export const UsagePlanPrice = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(100_000),
);

/** A binary path setting that decodes empty input to the provider's default executable. */
export const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export type ProviderSettingsFormControl = "text" | "password" | "textarea" | "switch" | "select";

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  /** The text names a folder: a relative one would depend on where the server was started. */
  readonly folder?: boolean | undefined;
  /** Choices for a `select` control. The first entry is the default. */
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  /** Shows the field only while the named select field holds one of these values. */
  readonly visibleWhen?:
    | { readonly field: string; readonly values: ReadonlyArray<string> }
    | undefined;
}

/** Secret fields declared by a settings schema, shared by persistence and client redaction. */
export function secretSettingsFields(schema: {
  readonly fields: Readonly<Record<string, Schema.Top>>;
}): ReadonlyArray<string> {
  return Object.entries(schema.fields).flatMap(([field, fieldSchema]) => {
    return isSecretSetting(fieldSchema) ? [field] : [];
  });
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      /** Store this credential separately and expose only whether it is configured to clients. */
      readonly settingsSecret?: boolean | undefined;
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

/** Mark a string or a record of strings as a credential in its settings schema. */
export function secretSetting<S extends Schema.Top>(schema: S): S["Rebuild"] {
  return schema.annotateKey({ settingsSecret: true });
}

export function isSecretSetting(schema: Schema.Top): boolean {
  const annotations = Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema);
  return annotations?.settingsSecret === true;
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

/** A provider settings struct whose fields the settings form renders in `order`. */
export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

export const CodexSettings = makeProviderSettingsSchema(
  {
    setupMode: Schema.optionalKey(Schema.Literals(["managed", "existing"])).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Codex binary used by this instance.",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CODEX_HOME path",
        description: "Custom Codex home and config directory.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          folder: true,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Shadow home path",
        description:
          "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
        providerSettingsForm: {
          placeholder: "~/.codex-t3/personal",
          folder: true,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to codex app-server on session start.",
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "shadowHomePath", "launchArgs"],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

// Empty, or an integer from 100,000 to 1,000,000. Shared by the full
// Claude settings schema and its patch so an out-of-range value fails at
// the update that introduced it.
const CLAUDE_AUTO_COMPACT_WINDOW_PATTERN = /^(?:|[1-9]\d{5}|1000000)$/;

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Claude binary used by this instance.",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CLAUDE_CONFIG_DIR path",
        description:
          "Custom Claude home and config directory. Keeps .claude.json and .claude separate.",
        providerSettingsForm: { placeholder: "~/.claude", clearWhenEmpty: "omit", folder: true },
      }),
    ),
    shareMainFolder: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Share chats with the main Claude folder",
        description:
          "Links the folder above to the main Claude folder's chats, settings and skills; its login stays its own. For a second subscription: sign in once with CLAUDE_CONFIG_DIR set to that folder.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    alwaysUseToken: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Always use the saved token",
        description:
          "Runs on the account of this provider's CLAUDE_CODE_OAUTH_TOKEN, not this computer's Claude login. For a second subscription that shares the same chats.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed on session start.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    autoCompactWindow: TrimmedString.check(
      Schema.isPattern(CLAUDE_AUTO_COMPACT_WINDOW_PATTERN),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Auto-compact after",
        description:
          "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
        providerSettingsForm: {
          placeholder: "e.g. 300000",
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: [
      "binaryPath",
      "homePath",
      "shareMainFolder",
      "alwaysUseToken",
      "autoCompactWindow",
      "launchArgs",
    ],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

/**
 * Antigravity ACP auth methods. Personal and Enterprise open a Google sign-in
 * in the browser. The API key and Agent Platform methods take credentials from
 * the instance config and never open a browser.
 */
export const ANTIGRAVITY_AUTH_METHODS = [
  { value: "oauth-personal", label: "Google account" },
  { value: "oauth-business", label: "Gemini Enterprise" },
  { value: "gemini-api-key", label: "Gemini API key" },
  { value: "agent-platform", label: "Agent Platform (Vertex AI)" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;
export const AntigravityAuthMethod = Schema.Literals(
  ANTIGRAVITY_AUTH_METHODS.map((method) => method.value),
);
export type AntigravityAuthMethod = typeof AntigravityAuthMethod.Type;
const antigravityGcpFieldVisibility = {
  field: "authMethod",
  values: ["oauth-business", "agent-platform"],
} satisfies ProviderSettingsFormAnnotation["visibleWhen"];

export const AntigravitySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethod: AntigravityAuthMethod.pipe(
      Schema.withDecodingDefault(Effect.succeed("oauth-personal" as const)),
      Schema.annotateKey({
        title: "Sign-in method",
        description:
          "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
        providerSettingsForm: {
          control: "select",
          options: ANTIGRAVITY_AUTH_METHODS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    apiKey: TrimmedString.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        description: "Gemini or Vertex AI express key. Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
          visibleWhen: { field: "authMethod", values: ["gemini-api-key", "agent-platform"] },
        },
      }),
    ),
    gcpProject: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "GCP project",
        description:
          "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
        providerSettingsForm: {
          placeholder: "my-project-id",
          clearWhenEmpty: "omit",
          visibleWhen: antigravityGcpFieldVisibility,
        },
      }),
    ),
    gcpLocation: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "GCP location",
        description: "Region for Gemini Enterprise or Agent Platform.",
        providerSettingsForm: {
          placeholder: "us-central1",
          clearWhenEmpty: "omit",
          visibleWhen: antigravityGcpFieldVisibility,
        },
      }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description: "Custom ACP executable. Leave empty to select automatically.",
        providerSettingsForm: { placeholder: "Automatic", clearWhenEmpty: "persist" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"] },
);
export type AntigravitySettings = typeof AntigravitySettings.Type;

/**
 * A read-only quota source outside this environment's provider CLIs. The
 * only kind today is a CLIProxyAPI hub, whose management API reports the
 * windows of every pooled account. The key travels in settings for now, like
 * provider environment secrets; it is redacted before reaching a client.
 */
export const UsageLimitSourceConfig = Schema.Struct({
  kind: Schema.Literal("cliproxy"),
  label: Schema.optional(TrimmedNonEmptyString),
  url: TrimmedNonEmptyString,
  managementKey: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("")), secretSetting),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type UsageLimitSourceConfig = typeof UsageLimitSourceConfig.Type;

/** A GitHub host name, lowercased on decode so `GitHub.com` and `github.com` are one entry. */
export const GitHubHost = TrimmedNonEmptyString.pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.toLowerCase()),
);

/**
 * One source control host's saved settings. Each host package declares the fields it reads in
 * its client definition's settings schema and decodes this blob with it; the environment stores
 * it whole, so a host this build does not ship keeps its settings. A field annotated as a secret
 * holds a string, or a string per server host, whose value lives in the server's secret store:
 * settings and clients only see a redaction marker for a saved one.
 */
export const SourceControlHostSettings = Schema.Record(Schema.String, Schema.Unknown);
export type SourceControlHostSettings = typeof SourceControlHostSettings.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpLogsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

export const SourceControlWritingStyleMode = Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type SourceControlWritingStyleMode = typeof SourceControlWritingStyleMode.Type;

export const SourceControlWritingStyleSettings = Schema.Struct({
  mode: SourceControlWritingStyleMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("repo_conventions" as const)),
  ),
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  followChangeRequestTemplates: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
});
export type SourceControlWritingStyleSettings = typeof SourceControlWritingStyleSettings.Type;

export const BranchNamingMode = Schema.Literals(["static", "semantic", "custom"]);
export type BranchNamingMode = typeof BranchNamingMode.Type;

export interface BranchNamingOptions {
  mode: BranchNamingMode;
  prefix: string;
  instructions: string;
}

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.seconds(30);
export const DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL = Duration.minutes(5);

export const BackgroundActivityProfile = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
]);
export type BackgroundActivityProfile = typeof BackgroundActivityProfile.Type;
export const DEFAULT_BACKGROUND_ACTIVITY_PROFILE: BackgroundActivityProfile = "balanced";

export const BackgroundActivityProfileSelection = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
  "custom",
]);
export type BackgroundActivityProfileSelection = typeof BackgroundActivityProfileSelection.Type;

export const BackgroundActivityOverrides = Schema.Struct({
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorActiveInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorIdleInterval: Schema.optionalKey(Schema.DurationFromMillis),
  idleClientTtl: Schema.optionalKey(Schema.DurationFromMillis),
  pauseWhenHostLocked: Schema.optionalKey(Schema.Boolean),
  pauseWhenHostLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenClientLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenOnBattery: Schema.optionalKey(Schema.Boolean),
});
export type BackgroundActivityOverrides = typeof BackgroundActivityOverrides.Type;

export const BackgroundActivitySettings = Schema.Struct({
  schemaVersion: Schema.Literal(1).pipe(Schema.withDecodingDefault(Effect.succeed(1 as const))),
  profile: BackgroundActivityProfileSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  baseProfile: Schema.optionalKey(BackgroundActivityProfile),
  overrides: BackgroundActivityOverrides.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type BackgroundActivitySettings = typeof BackgroundActivitySettings.Type;

/**
 * Settings > Agents: how SSHCode shapes every agent it runs. Each level is stored as a
 * string, so a level added later never breaks an older client; read them through
 * `agentBehaviorLevels`, which turns anything unknown into "default".
 */
export const AGENT_TOKEN_LEVELS = ["low", "default", "high"] as const;
export const AGENT_SUBAGENT_LEVELS = ["none", "low", "default", "high"] as const;
export const AGENT_QUESTION_LEVELS = ["fewer", "default", "more"] as const;
export const AGENT_VERIFICATION_LEVELS = ["light", "default", "thorough"] as const;
export const AGENT_REPLY_LEVELS = ["short", "default", "detailed"] as const;

const agentLevelField = Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("default")));
export const AgentBehaviorSettings = Schema.Struct({
  /** Token use: low trims SSHCode's extras toward the native harness; high adds live progress. */
  tokens: agentLevelField,
  /** How readily leads start subagents on other models; none turns SSHCode delegation off. */
  subagents: agentLevelField,
  /** How often agents stop to ask the user instead of deciding. */
  questions: agentLevelField,
  /** How much agents check their work before calling it done. */
  verification: agentLevelField,
  /** How long agents' replies are. */
  replies: agentLevelField,
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type AgentBehaviorSettings = typeof AgentBehaviorSettings.Type;

export interface AgentBehaviorLevels {
  readonly tokens: (typeof AGENT_TOKEN_LEVELS)[number];
  readonly subagents: (typeof AGENT_SUBAGENT_LEVELS)[number];
  readonly questions: (typeof AGENT_QUESTION_LEVELS)[number];
  readonly verification: (typeof AGENT_VERIFICATION_LEVELS)[number];
  readonly replies: (typeof AGENT_REPLY_LEVELS)[number];
}

export const DEFAULT_AGENT_BEHAVIOR: AgentBehaviorLevels = {
  tokens: "default",
  subagents: "default",
  questions: "default",
  verification: "default",
  replies: "default",
};

function agentLevel<const L extends readonly string[]>(levels: L, value: unknown): L[number] {
  return typeof value === "string" && levels.includes(value) ? value : "default";
}

/** The stored levels, with anything missing or unknown read as "default". */
export function agentBehaviorLevels(
  settings: Partial<Record<keyof AgentBehaviorLevels, unknown>> | null | undefined,
): AgentBehaviorLevels {
  return {
    tokens: agentLevel(AGENT_TOKEN_LEVELS, settings?.tokens),
    subagents: agentLevel(AGENT_SUBAGENT_LEVELS, settings?.subagents),
    questions: agentLevel(AGENT_QUESTION_LEVELS, settings?.questions),
    verification: agentLevel(AGENT_VERIFICATION_LEVELS, settings?.verification),
    replies: agentLevel(AGENT_REPLY_LEVELS, settings?.replies),
  };
}

/**
 * How assistant text reaches clients while a turn runs.
 * - `turn`: hold the whole message until the turn finishes or pauses.
 * - `paragraph`: deliver each finished paragraph or closed code block.
 */
export const ResponseStreamingMode = Schema.Literals(["turn", "paragraph"]);
export type ResponseStreamingMode = typeof ResponseStreamingMode.Type;

/**
 * Server settings a project may override. Every other server setting is
 * environment-wide: providers, keybindings, observability, device hosts,
 * background activity, theme. UI, search and the write planner derive
 * eligibility from this list, so adding a key here is the whole opt-in.
 */
const StorageRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
);
const SettledWorktreeRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3650 })),
);

export const WorktreeKeepWhen = Schema.Literals([
  "any-local-files",
  "uncommitted-changes",
  "tracked-changes",
]);
export type WorktreeKeepWhen = typeof WorktreeKeepWhen.Type;

export const WorktreeCleanupRules = Schema.Struct({
  worktreeKeepWhen: WorktreeKeepWhen.pipe(
    Schema.withDecodingDefault(Effect.succeed("uncommitted-changes")),
  ),
  worktreeAfterDays: StorageRetentionDays,
  worktreeSettledAfterDays: SettledWorktreeRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  worktreeOnMerge: Schema.Boolean,
  worktreeOnDelete: Schema.Boolean,
  worktreeUnchanged: Schema.Boolean,
});
export type WorktreeCleanupRules = typeof WorktreeCleanupRules.Type;

export const WorktreeCleanup = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("off") }),
    Schema.Struct({ mode: Schema.Literal("custom"), rules: WorktreeCleanupRules }),
  ]),
);
export type WorktreeCleanup = typeof WorktreeCleanup.Type;

export const PROJECT_SCOPED_SERVER_SETTING_KEYS = [
  "worktreeCleanup",
  "defaultModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "defaultAutoPull",
  "defaultProjectScripts",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "sourceControlWritingStyle",
  "removeAgentCreditsOnMerge",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "pullRequestMergeMethod",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "continueThreadsAfterServerUpdate",
  "responseStreamingMode",
  "mcpServers",
  "disabledSkills",
] as const;
export type ProjectScopedServerSettingKey = (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number];

export const ProjectProviderInstanceOverride = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type ProjectProviderInstanceOverride = typeof ProjectProviderInstanceOverride.Type;

/**
 * One project's overrides. An absent key inherits the environment value;
 * `null` is a real value where the environment type is nullable (no default
 * model, no dedicated writer model, never auto-settle).
 *
 * `providerInstances` sits outside `PROJECT_SCOPED_SERVER_SETTING_KEYS`:
 * every other key replaces its `ServerSettings` field whole, while this one
 * keeps the settings.json shape but overrides field by field, per
 * `ProviderInstanceId`. Only `enabled` is overridable today. An instance id
 * or field absent here inherits the machine value, and a present `enabled`
 * wins in either direction, so a project can turn on an instance the machine
 * disabled, or turn off one the machine enabled. See
 * `resolveProjectProviderInstanceEnabled` for the combined resolution.
 */
export const ProjectSettingsOverrides = Schema.Struct({
  worktreeCleanup: Schema.optionalKey(WorktreeCleanup),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: ForwardCompatibleOptional(WorktreeSubmodules),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  textGenerationModelSelection: Schema.optionalKey(ModelSelection),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideInstructions: Schema.optionalKey(TrimmedString),
  sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSettings),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  providerInstances: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ProjectProviderInstanceOverride),
  ),
  // Sparse: merged per name over the environment's value, not a replacement.
  mcpServers: Schema.optionalKey(McpServerProjectOverrides),
  disabledSkills: ForwardCompatibleOptional(DisabledSkillsProjectOverride),
} satisfies Record<ProjectScopedServerSettingKey | "providerInstances", unknown>);
export type ProjectSettingsOverrides = typeof ProjectSettingsOverrides.Type;

/**
 * Whether `null` is a stored override value for this key rather than "unset".
 * Clients writing a project override treat null for every other key as a
 * request to remove the override, so a picker's "Inherit" item and the row's
 * reset do the same thing.
 */
export function isNullableProjectSettingsOverride(key: ProjectScopedServerSettingKey): boolean {
  return NULLABLE_PROJECT_SETTINGS_OVERRIDES.has(key);
}
const NULLABLE_PROJECT_SETTINGS_OVERRIDES: ReadonlySet<ProjectScopedServerSettingKey> = new Set<
  {
    [K in ProjectScopedServerSettingKey]: null extends ProjectSettingsOverrides[K] ? K : never;
  }[ProjectScopedServerSettingKey]
>([
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "pullRequestMergeMethod",
  "sidebarAutoSettleAfterDays",
]);

export const StorageCleanupReportEntry = Schema.Struct({
  kind: Schema.Literals(["worktree", "browser-artifacts", "logs"]),
  outcome: Schema.Literals(["removed", "kept", "failed"]),
  reason: Schema.String,
  path: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.NullOr(Schema.String),
  bytes: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  files: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  removable: Schema.optionalKey(Schema.Boolean),
});
export type StorageCleanupReportEntry = typeof StorageCleanupReportEntry.Type;
export const StorageDatabaseReport = Schema.Struct({
  databaseBytes: Schema.Number,
  freelistBytes: Schema.Number,
  walBytes: Schema.Number,
  estimatedGainBytes: Schema.Number,
  freeDiskBytes: Schema.Number,
  requiredFreeBytes: Schema.Number,
  mode: Schema.Literals(["vacuum", "incremental"]),
  canReclaim: Schema.Boolean,
  reclaimedBytes: Schema.optionalKey(Schema.Number),
  checkpointBusy: Schema.optionalKey(Schema.Boolean),
});
export type StorageDatabaseReport = typeof StorageDatabaseReport.Type;
export const StorageCleanupInput = Schema.Struct({
  action: Schema.optionalKey(
    Schema.Literals(["preview", "cancel-stale-queued-runs", "reclaim-space", "remove-worktree"]),
  ),
  previewId: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
});
export type StorageCleanupInput = typeof StorageCleanupInput.Type;
export class StorageMaintenanceError extends Schema.TaggedError<StorageMaintenanceError>()(
  "StorageMaintenanceError",
  {
    message: Schema.String,
  },
) {}
export const StorageCleanupReport = Schema.Struct({
  trigger: Schema.Literals(["automatic", "manual"]),
  startedAt: Schema.String,
  finishedAt: Schema.String,
  entries: Schema.Array(StorageCleanupReportEntry),
  counts: Schema.Struct({ removed: Schema.Number, kept: Schema.Number, failed: Schema.Number }),
  omittedCount: Schema.Number,
  bytesFreed: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  maintenance: Schema.optionalKey(
    Schema.Struct({
      previewId: Schema.String,
      staleQueuedRunCount: Schema.Number,
      database: Schema.NullOr(StorageDatabaseReport),
      message: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type StorageCleanupReport = typeof StorageCleanupReport.Type;

/** How full a computer's disk is and what SSHCode has on it, for Settings > Storage. */
export const StorageUse = Schema.Struct({
  freeBytes: Schema.NullOr(Schema.Number),
  totalBytes: Schema.NullOr(Schema.Number),
  /** Named for people. A size is null when it took too long to read. */
  parts: Schema.Array(Schema.Struct({ name: Schema.String, bytes: Schema.NullOr(Schema.Number) })),
});
export type StorageUse = typeof StorageUse.Type;

/** Exact names relative to a checkout, portable across computers. */
export function parseKeptWorktreePaths(value: string) {
  if (value.trim() === "") return [];
  const paths = value.split(",").map((item) => item.trim());
  if (
    paths.some(
      (entry) =>
        // oxlint-disable-next-line no-control-regex -- Control characters make lstat throw instead of ENOENT.
        /[\u0000-\u001f\u007f\\:*?"<>|]/.test(entry) ||
        entry
          .split("/")
          .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git"),
    )
  )
    return null;
  return paths;
}

export const StorageCleanupSettings = Schema.Struct({
  keptPaths: Schema.optionalKey(Schema.String),
  worktreeKeepWhen: WorktreeKeepWhen.pipe(
    Schema.withDecodingDefault(Effect.succeed("uncommitted-changes")),
  ),
  worktreeAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  worktreeSettledAfterDays: SettledWorktreeRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  worktreeOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeOnDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeUnchanged: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  browserArtifactsAfterDays: StorageRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  logsAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type StorageCleanupSettings = typeof StorageCleanupSettings.Type;

/**
 * One API key shared by provider instances. The value is a secret: stored
 * outside settings.json and never sent to clients, like sensitive variables.
 */
export const SharedKey = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});
export type SharedKey = typeof SharedKey.Type;

const isDoneTime = Schema.is(Schema.Int);
// A newer mark must not make all the other offers reappear. Files keep the
// unrecognized entries separately, while a client only sees dates it can use.
const OverviewDone = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Int, Schema.Unknown.annotate({ neverWritten: true })]),
).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.Int),
    SchemaTransformation.transform({
      decode: (marks) =>
        Object.fromEntries(
          Object.entries(marks).filter((pair): pair is [string, number] => isDoneTime(pair[1])),
        ),
      encode: (marks) => marks,
    }),
  ),
);

/**
 * Choices the owner's devices share, each with when it was made (epoch ms). Servers and devices
 * combine copies with `mergeSharedChoices`, so the newest choice ends up on all of them.
 */
export const SharedChoices = Schema.Struct({
  /** What a message sent while the agent works does. */
  followUp: Schema.optionalKey(
    Schema.Struct({ value: Schema.Literals(["queue", "steer"]), at: Schema.Int }),
  ),
  /** Usage rings by limit pool key, and the providers whose plans share one ring. */
  usageRings: Schema.optionalKey(
    Schema.Struct({
      shown: Schema.Record(Schema.String, Schema.Boolean),
      combined: Schema.Array(Schema.String),
      at: Schema.Int,
    }),
  ),
  /**
   * How a computer's sidebar draws those plans; unset means rings. Its own dated choice, so a
   * device that predates it can change which plans show without undoing it.
   */
  usageShownAs: Schema.optionalKey(
    Schema.Struct({ value: Schema.Literals(["rings", "bars"]), at: Schema.Int }),
  ),
  /** Overview offers already acted on, by offer id, with when. */
  overviewDone: Schema.optionalKey(OverviewDone),
});
export type SharedChoices = typeof SharedChoices.Type;

export const ServerSettings = Schema.Struct({
  // Null until the legacy desktop preference is imported once.
  workflowsBeta: Schema.NullOr(Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  modelRankings: ModelRankings.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  computerUse: ComputerUseSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COMPUTER_USE_SETTINGS)),
  ),
  agentToolPolicy: AgentToolPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_TOOL_POLICY)),
  ),
  /** Clean prepared worktrees kept for the repository with the latest new worktree. Omitted uses one. */
  spareWorktrees: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  ),
  // Null means no client has migrated this preference yet; an empty value is
  // authoritative so another device cannot resurrect cleared preferences.
  favorites: Schema.NullOr(ModelFavorites).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  providerModelPreferences: Schema.NullOr(ProviderModelPreferences).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  worktreeCleanup: WorktreeCleanup.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  storageCleanup: StorageCleanupSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(StorageCleanupSettings)({}))),
  ),
  /**
   * Absolute directory new worktrees are created under, e.g. `D:\worktrees`
   * or `~/worktrees`. Empty uses `<SSHCode home>/worktrees`.
   */
  worktreesDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /**
   * Custom locations used before the current one. Server-maintained so
   * worktrees left there stay eligible for cleanup and review diffs.
   */
  previousWorktreesDirectories: Schema.Array(TrimmedString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  responseStreamingMode: ResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  /** Let supported providers prepare a shorter context while this turn works. */
  backgroundCompactionEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  keepIdleClaudeChatsWarm: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Hosts without the desktop app: hold an OS sleep inhibitor while a run is active. A closed
  // laptop lid still sleeps the machine. The desktop app keeps the computer awake on its own.
  keepAwakeWhileAgentsWork: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // New chats, subagents and scheduled chats start on whichever of the user's accounts of one
  // provider has the most to spare. Off keeps the account last used or asked for. Chats that
  // already run are never moved either way.
  balanceAccounts: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Machine-wide typecheck/test slots shared by every agent. */
  heavySlots: HeavySlots.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_HEAVY_SLOTS))),
  /** Optional runner command template for `t3 heavy --remote`; empty uses local slots. */
  heavyRemote: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Account-tip dismissals saved by older clients. Current clients use thread metadata. */
  accountTipDismissedThreads: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Public provider incident feeds are read only while a chat runs. Off shows no incident marks.
  providerIncidentsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Retain the update-era key. On by default so restarts resume the work they
  // interrupted; recovery stops after three automatic continuations in a row.
  continueThreadsAfterServerUpdate: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * Whether agents may drive the in-app preview browser. Turning this off
   * withholds the MCP credential, so the `t3-code` server (and with it every
   * `preview_*` tool) is never attached to a provider session, and the prompt
   * text describing those tools is dropped along with them. The user's own
   * browser panel is unaffected — this gates agent access only.
   *
   * Server-authoritative rather than client-local: tool injection and prompt
   * construction both happen on the server, and the answer must not differ
   * between a desktop window and a phone attached to the same server.
   */
  enableAgentBrowserAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  projectAgentBrowserAccessOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultAutoPull: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  defaultProjectScripts: Schema.Array(ProjectScript).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  projectScriptOverrides: Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  projectAutoPullOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  defaultRuntimeMode: RuntimeMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE)),
  ),
  /**
   * `false` unmounts the end-to-end encrypted socket `GET /api/e2e/ws` and
   * its require rule; absent or `true`, both are on. Read once at server
   * start. Written only by editing settings.json (not in
   * `ServerSettingsPatch`): it is the way back, not a feature switch.
   */
  e2eSocket: Schema.optionalKey(Schema.Boolean),
  /**
   * Per-project overrides of the keys in `PROJECT_SCOPED_SERVER_SETTING_KEYS`,
   * plus `providerInstances`. The source of truth for project
   * settings; `projectAgentBrowserAccessOverrides`, `projectAutoPullOverrides`
   * and `projectScriptOverrides` are derived views kept for one release so
   * older clients keep reading them.
   */
  projectSettingsOverrides: Schema.Record(ProjectId, ProjectSettingsOverrides).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /**
   * Whether the legacy per-project fields have been folded into
   * `projectSettingsOverrides`. The fold runs once so a later reset in the
   * settings UI is not undone by the next server start.
   */
  projectSettingsFolded: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Whether agents may drive simulators and emulators. Gates the `device_*`
   * MCP tools and the preconfigured `agent-device` CLI the same way
   * `enableAgentBrowserAccess` gates the browser: server-authoritative, applied
   * when the provider session is prepared. The user's own Device panel is
   * unaffected.
   */
  enableAgentDeviceAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Whether agents this server did not launch (Grok Bot, Claude Code on
   * another machine, any MCP client) may sign in to `/mcp`. Off, the sign-in
   * endpoints refuse and existing outside-agent tokens stop working until it
   * is turned back on. Agents SSHCode starts are unaffected.
   */
  outsideAgents: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Whether this server may install and run T3's device helper processes.
   * Kept separate from agent access so enabling the user's Device panel does
   * not also grant providers control of simulators and emulators.
   */
  enableDeviceSupport: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Whether the server-local Device panel setup flow has been completed. */
  deviceOnboardingCompleted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deviceHosts: SshDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  sidebarAutoSettleAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)),
  ),
  chatListTabsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // A client can see several servers, including one reconnecting with an older choice.
  chatListTabsChangedAt: Schema.optionalKey(Schema.Int),
  sharedChoices: SharedChoices.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  snoozeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  autoResumeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Leads rate checked subagent results (`grades` on subagent tools) to feed model rankings. */
  subagentGrading: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  teamBoardHandOffs: Schema.optionalKey(Schema.Boolean),
  /** Settings > Agents levels; read through `agentBehaviorLevels`. */
  agentBehavior: AgentBehaviorSettings,
  // Server-stamped on every agentBehavior write, so a phone that sees several servers shows the latest.
  agentBehaviorChangedAt: Schema.optionalKey(Schema.Int),
  /** Settings > Bots; off by default. Read through `botsSettings`. */
  bots: BotsSettings,
  /**
   * Auto may ask Perplexity through OpenRouter (ZDR) or, as a fallback, Gemini Decision 2
   * through Google AI Studio with the dedicated Ultra key. Off keeps decisions local.
   */
  autoModelDecision: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * The owner's Auto switch for every device on this server. Unset means on, until the first
   * owner device with its own saved choice seeds it (`migrateModelPreferences`).
   */
  autoModelEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleKeepPullRequests: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  sidebarAutoSettleOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  backgroundActivity: BackgroundActivitySettings,
  // Legacy flat fields retained for old settings files and old clients. New
  // consumers should resolve `backgroundActivity` instead.
  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  providerHealthRefreshInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL)),
    ),
  ),
  backgroundActivityProfile: BackgroundActivityProfile.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  defaultTheme: DefaultThemePreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /**
   * When the environment's theme was last set, so clients can tell a re-set
   * of the same value from one they already applied: `sshcode theme set` must act
   * even when it names the theme it named before. Empty on environments
   * provisioned by builds that predate it, where clients fall back to
   * applying once per value.
   */
  defaultThemeSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  /**
   * The icon clients draw for this environment. Null means "use what the
   * server detected" (`environment.platform.machine`), falling back to a
   * generic server. Lives on the server, not the client, so every device
   * sees the same machine. A kind picked on a newer server decodes as null
   * here rather than failing the whole settings snapshot for an older client.
   */
  environmentIcon: ForwardCompatibleNullable(EnvironmentMachineKind).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Null means inherit: the repository's t3.json, then "local". The old
   * default "local" was never persisted (defaults are stripped on write), so
   * it now decodes as inherit, which resolves the same way because the old
   * chain also let t3.json outrank the environment. Null stays off the wire
   * so older clients, which require a literal here, keep decoding.
   */
  defaultThreadEnvMode: OmittedWhenNull(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * Null defers to the repository's t3.json, then to recursive. A value
   * picked on a newer server decodes as null here rather than failing the
   * whole settings snapshot for an older client.
   */
  worktreeSubmodules: ForwardCompatibleNullable(WorktreeSubmodules).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_TEXT_GENERATION_MODEL,
        options: [
          {
            id: "reasoningEffort",
            value: DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
          },
        ],
      }),
    ),
  ),
  branchNamingMode: BranchNamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("static" as const)),
  ),
  branchNamePrefix: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("t3"))),
  branchNameInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  removeAgentCreditsOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  sourceControlWritingStyle: SourceControlWritingStyleSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  sourceControlWriterModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Beta: review guides on this server. Off hides the Guide tab in every client and refuses to
   * write guides, for people and agents alike.
   */
  reviewGuidesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * The model that reads a pull request to write its review guide. It investigates a checkout
   * over many turns, so it can want a stronger model than one-shot writing. `null` uses the
   * source control writer model.
   */
  reviewGuideModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * The maintainer's taste for review guides: what to dwell on, skip, or order first. Shapes the
   * guide's emphasis only; the output format and coverage rules stay fixed.
   */
  reviewGuideInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /**
   * The merge method pull requests start with; `null` reuses the method
   * last chosen on this device. Server-side so a project can override it
   * like any other project setting.
   */
  pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** A chat moving to another model carries a brief of the work so far, besides its history. */
  handoffBriefEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Who writes that brief. `null` asks the model being left, which knows the chat best; a model
   * writes it from the chat's transcript instead, which also works when the account being left
   * is out of usage.
   */
  handoffBriefModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),

  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Keyed by source control host kind, such as `gitcafe`; see `SourceControlHostSettings`. */
  sourceControlHosts: Schema.Record(Schema.String, SourceControlHostSettings).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // Keyed by a user-chosen id so a source keeps its rows across edits. Entries
  // this build cannot decode round-trip untouched, as provider instances do.
  usageLimitSources: Schema.Record(UsageLimitSourceId, UsageLimitSourceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** API keys pasted once and linked from any provider instance's variables. */
  sharedKeys: Schema.Record(SharedKeyId, SharedKey).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Allows this server to read the Cursor CLI's macOS Keychain login for account usage. */
  cursorKeychainUsageEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** Exact model IDs, applied to past and future usage on this environment. */
  usagePriceOverrides: Schema.Record(TrimmedNonEmptyString, UsageModelPriceOverride).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /**
   * What the user pays a month, in USD, for the plan behind a provider instance,
   * by instance id. Usage compares models by what they really cost with it.
   */
  usagePlanPrices: Schema.Record(TrimmedNonEmptyString, UsagePlanPrice).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Early limit resets providers announced, by driver. */
  announcedResets: Schema.Record(ProviderDriverKind, AnnouncedReset).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Look for posts on X that announce an early Codex reset. Needs X search. */
  watchAnnouncedResets: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Exact model ID to the model its usage counts as, such as a preview slug to
   * its released name. The mapped model is priced and reported as its target.
   */
  usageModelAliases: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /**
   * Confines T3 Connect's managed `cloudflared` process on macOS so it can
   * open origin connections only to this server's local port. Off by default;
   * changes take effect at the next connector start and never restart a
   * connected tunnel.
   */
  confineManagedTunnel: Schema.optionalKey(Schema.Boolean),
  /**
   * Links with chats on other computers (Settings › Connections). Absent means off: no link
   * routes, invites, pastes or link tools. A server that knows the setting always reports it to
   * clients, so its absence there means the server predates it.
   */
  remoteLinks: Schema.optionalKey(Schema.Boolean),
  /** Read-only diagnostics for entries excluded from this environment's effective settings. */
  mcpServerIssues: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        reason: Schema.String,
        projectId: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /** MCP servers T3 adds to supported provider sessions, keyed by server name. */
  mcpServers: McpServers.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Skill names hidden from every agent on this environment. */
  disabledSkills: DisabledSkills.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

/**
 * Read the legacy `enabled` flag embedded in a provider instance config
 * blob. The envelope-level `ProviderInstanceConfig.enabled` is the single
 * flag going forward; this reader exists for old settings files that still
 * carry the flag in-config.
 */
export const providerInstanceConfigEnabledFlag = (config: unknown): boolean | undefined => {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return undefined;
  }
  const enabled = (config as { readonly enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
};

/**
 * Built-in drivers that stay off until the user turns them on. Matches the
 * `enabled` decoding default of each driver's settings schema.
 */
const DEFAULT_DISABLED_PROVIDER_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "grok", "muse", "pi", "opencode", "antigravity"].map((driver) =>
    ProviderDriverKind.make(driver),
  ),
);

/** Built-in drivers whose default instance runs before the user configures it. */
const DEFAULT_ENABLED_DEFAULT_INSTANCES: ReadonlySet<ProviderInstanceId> = new Set(
  ["codex", "claudeAgent", "stepCode"].map((instanceId) => ProviderInstanceId.make(instanceId)),
);

/**
 * Whether the built-in default instance at `instanceId` is enabled while
 * settings have no `providerInstances` entry for it. Codex and Claude start
 * on, as does Step Code when its local CLI is detected.
 */
export const isUnconfiguredDefaultInstanceEnabled = (instanceId: ProviderInstanceId): boolean =>
  DEFAULT_ENABLED_DEFAULT_INSTANCES.has(instanceId);

/**
 * Default enabled state for a driver when neither the envelope nor the config
 * blob carries a flag. Unknown (fork) drivers default to enabled.
 */
const defaultEnabledForDriver = (driver: ProviderDriverKind): boolean =>
  !DEFAULT_DISABLED_PROVIDER_DRIVERS.has(driver);

/**
 * Resolve whether a configured provider instance is enabled. An explicit
 * false on either the envelope or the in-config flag wins (most
 * restrictive), so a user's disable is never silently undone by the other
 * flag. Otherwise: envelope, then config, then the driver's default.
 */
export const resolveProviderInstanceEnabled = (
  instance: Pick<ProviderInstanceConfig, "driver" | "enabled" | "config">,
): boolean => {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  if (instance.enabled === false || configEnabled === false) {
    return false;
  }
  return instance.enabled ?? configEnabled ?? defaultEnabledForDriver(instance.driver);
};

/**
 * Effective enablement for a provider instance within a project: the
 * project's `providerInstances[id].enabled` override when set, otherwise the
 * machine-wide `resolveProviderInstanceEnabled` value. `projectId` of `null`
 * (no project in scope) always resolves to the machine-wide value.
 */
export const resolveProjectProviderInstanceEnabled = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
): boolean => {
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (override !== undefined) return override;
  const instanceConfig = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  return instanceConfig !== undefined
    ? resolveProviderInstanceEnabled(instanceConfig)
    : isUnconfiguredDefaultInstanceEnabled(instanceId);
};

export const ServerSettingsOperation = Schema.Literals([
  "normalize",
  "check-exists",
  "create-provider-instance",
  "edit-provider-instance",
  "edit-device-host",
  "read-file",
  "read-provider-history",
  "read-project-settings",
  "read-secret",
  "remove-secret",
  "remove-stale-secret",
  "write-secret",
  "write-file",
  "prepare-directory",
]);
export type ServerSettingsOperation = typeof ServerSettingsOperation.Type;

export class ServerSettingsError extends Schema.TaggedError<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    operation: ServerSettingsOperation,
    providerInstanceId: Schema.optional(Schema.String),
    environmentVariable: Schema.optional(Schema.String),
    // Validation failures (e.g. a create colliding with an existing
    // instance) originate without an upstream defect.
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const key =
      this.environmentVariable === undefined
        ? "A saved key"
        : `The saved value of ${this.environmentVariable}`;
    switch (this.operation) {
      case "write-file":
      case "prepare-directory":
        return `The settings could not be saved to ${this.settingsPath}. Check that the disk is not full and that the file can be changed.`;
      case "check-exists":
      case "read-file":
        return `The settings in ${this.settingsPath} could not be read. Correct that file, or move it away to start with the defaults.`;
      case "create-provider-instance":
        return `There is already a provider with the id ${this.providerInstanceId}.`;
      case "edit-provider-instance":
        return "This provider changed in another window. Check its settings and try again.";
      case "edit-device-host":
        return "This device host changed. Check the latest hosts before trying again.";
      case "read-secret":
        return `${key} could not be read. Enter it again in Settings.`;
      case "write-secret":
      case "remove-secret":
      case "remove-stale-secret":
        return `${key} could not be changed. Check that the disk is not full, then try again.`;
      case "read-project-settings":
      case "read-provider-history":
        return "The settings on this computer could not be read. Try again.";
      case "normalize":
        return "These settings were not accepted. Check what you entered, then try again.";
    }
  }
}

// ── Unified type ─────────────────────────────────────────────────────

export type UnifiedSettings = Omit<
  ServerSettings,
  keyof ModelPreferences | "workflowsBeta" | "autoModelEnabled"
> &
  ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const WorktreeRuleKeys = Schema.Array(Schema.Literals(Struct.keys(WorktreeCleanupRules.fields)));

export const ServerSettingsPatch = Schema.Struct({
  workflowsBeta: Schema.optionalKey(Schema.Boolean),
  modelRankings: Schema.optionalKey(ModelRankings),
  computerUse: Schema.optionalKey(ComputerUseSettings),
  agentToolPolicy: Schema.optionalKey(AgentToolPolicy),
  moveModelFavorite: Schema.optionalKey(
    Schema.Struct({ from: ModelFavorite, to: ModelFavorite, shown: ModelFavorites }),
  ),
  setModelFavorites: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...ModelFavorite.fields, favorite: Schema.Boolean })),
  ),
  setModelsHidden: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...ModelFavorite.fields, hidden: Schema.Boolean })),
  ),
  setProviderModelOrder: Schema.optionalKey(
    Schema.Struct({ provider: ProviderInstanceId, modelOrder: Schema.Array(TrimmedString) }),
  ),
  favorites: Schema.optionalKey(ModelFavorites),
  providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
  // Applied under the settings service's write lock, only while still unset.
  migrateModelPreferences: Schema.optionalKey(
    Schema.Struct({
      favorites: Schema.optionalKey(ModelFavorites),
      providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
      autoModelEnabled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  worktreeCleanup: Schema.optionalKey(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({ mode: Schema.Literal("off") }),
        Schema.Struct({
          mode: Schema.Literal("custom"),
          rules: Schema.Struct({
            worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
            worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
            worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
            worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
            worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
            worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
          }),
        }),
      ]),
    ),
  ),
  storageCleanup: Schema.optionalKey(
    Schema.Struct({
      keptPaths: Schema.optionalKey(Schema.String),
      worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
      worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
      worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
      worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
      worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
      worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
      browserArtifactsAfterDays: Schema.optionalKey(StorageRetentionDays),
      logsAfterDays: Schema.optionalKey(StorageRetentionDays),
    }),
  ),
  worktreesDirectory: Schema.optionalKey(TrimmedString),
  // Server settings
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  backgroundCompactionEnabled: Schema.optionalKey(Schema.Boolean),
  keepIdleClaudeChatsWarm: Schema.optionalKey(Schema.Boolean),
  keepAwakeWhileAgentsWork: Schema.optionalKey(Schema.Boolean),
  balanceAccounts: Schema.optionalKey(Schema.Boolean),
  heavySlots: Schema.optionalKey(HeavySlots),
  heavyRemote: Schema.optionalKey(TrimmedString),
  accountTipDismissedThreads: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Legacy client command to append against the latest server list. */
  dismissAccountTipForThread: Schema.optionalKey(TrimmedNonEmptyString),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  providerIncidentsEnabled: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  outsideAgents: Schema.optionalKey(Schema.Boolean),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  projectAgentBrowserAccessOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  projectScriptOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))),
  ),
  projectAutoPullOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  rememberChatRuntimeMode: Schema.optionalKey(
    Schema.Struct({ mode: RuntimeMode, projectId: Schema.optionalKey(ProjectId) }),
  ),
  /**
   * Without projectSettingsOverrideKeys, each entry replaces that project's
   * whole override set and `null` removes it. A null field can be a real choice.
   *
   * Omitting `providerInstances`, `mcpServers` or `disabledSkills` preserves the stored
   * map so an older client can edit other fields. An explicit empty map clears it.
   */
  projectSettingsOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(ProjectSettingsOverrides)),
  ),
  /**
   * Limit each project edit to these fields. A missing field resets it, even
   * when the whole entry is null. Clients still send full entries for older servers.
   */
  projectSettingsOverrideKeys: Schema.optionalKey(
    Schema.Array(Schema.Literals([...PROJECT_SCOPED_SERVER_SETTING_KEYS, "providerInstances"])),
  ),
  /** Edit these rules only while the project still has a custom cleanup policy. */
  projectWorktreeRuleKeys: Schema.optionalKey(WorktreeRuleKeys),
  /** In a mixed group, only these checkouts already had a custom policy. */
  projectWorktreeRuleKeysByProject: Schema.optionalKey(Schema.Record(ProjectId, WorktreeRuleKeys)),
  /** The writing style and template rows share a single project override. */
  projectWritingStyleKeys: Schema.optionalKey(
    Schema.Array(Schema.Literals(Struct.keys(SourceControlWritingStyleSettings.fields))),
  ),
  /** Limit a project's provider override edit or reset to this account. */
  projectProviderInstanceId: Schema.optionalKey(ProviderInstanceId),
  /** A project editor changes one server, possibly under a new name. */
  projectMcpServerEdit: Schema.optionalKey(
    Schema.Struct({
      name: McpServerName,
      from: Schema.optionalKey(McpServerName),
      only: Schema.optionalKey(Schema.Literals(["enabled", "transport", "none", "inherited"])),
    }),
  ),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  enableDeviceSupport: Schema.optionalKey(Schema.Boolean),
  deviceOnboardingCompleted: Schema.optionalKey(Schema.Boolean),
  deviceHosts: Schema.optionalKey(SshDeviceHostConfigs),
  /** The host list shown when the editor or removal question opened on this computer. */
  expectedDeviceHosts: Schema.optionalKey(SshDeviceHostConfigs),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  autoResumeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  subagentGrading: Schema.optionalKey(Schema.Boolean),
  /** Levels not sent keep their stored value (patches deep-merge). */
  agentBehavior: Schema.optionalKey(
    Schema.Struct({
      tokens: Schema.optionalKey(Schema.String),
      subagents: Schema.optionalKey(Schema.String),
      questions: Schema.optionalKey(Schema.String),
      verification: Schema.optionalKey(Schema.String),
      replies: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The switch merges on its own; a list replaces the stored one (the server writes it). */
  bots: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      list: Schema.optionalKey(Schema.Array(Bot)),
    }),
  ),
  autoModelDecision: Schema.optionalKey(Schema.Boolean),
  autoModelEnabled: Schema.optionalKey(Schema.Boolean),
  chatListTabsEnabled: Schema.optionalKey(Schema.Boolean),
  /** Merged into the stored choices; an older choice never replaces a newer one. */
  sharedChoices: Schema.optionalKey(SharedChoices),
  snoozeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  backgroundActivity: Schema.optionalKey(
    Schema.Struct({
      schemaVersion: Schema.optionalKey(Schema.Literal(1)),
      profile: Schema.optionalKey(BackgroundActivityProfileSelection),
      baseProfile: Schema.optionalKey(BackgroundActivityProfile),
      overrides: Schema.optionalKey(BackgroundActivityOverrides),
      /** Apply only this edit. Older computers still receive the full profile. */
      edit: Schema.optionalKey(
        Schema.Literals(["baseProfile", ...Struct.keys(BackgroundActivityOverrides.fields)]),
      ),
    }),
  ),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  backgroundActivityProfile: Schema.optionalKey(BackgroundActivityProfile),
  environmentIcon: Schema.optionalKey(Schema.NullOr(EnvironmentMachineKind)),
  defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(ThreadEnvMode)),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: Schema.optionalKey(Schema.NullOr(WorktreeSubmodules)),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  sourceControlWritingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(SourceControlWritingStyleMode),
      customInstructions: Schema.optionalKey(TrimmedString),
      followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuidesEnabled: Schema.optionalKey(Schema.Boolean),
  reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideInstructions: Schema.optionalKey(TrimmedString),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  handoffBriefEnabled: Schema.optionalKey(Schema.Boolean),
  handoffBriefModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
      otlpLogsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  /**
   * Merges per host: a patched field replaces the saved one, so a client sends a per-server-host
   * map whole, with the redaction marker for each saved secret it keeps. An empty or omitted
   * secret is removed from the secret store.
   */
  sourceControlHosts: Schema.optionalKey(Schema.Record(Schema.String, SourceControlHostSettings)),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  // Per-entry, unlike `providerInstances`: a client only ever adds or removes
  // one source, and sending the whole map races another edit that has not
  // echoed back yet. `null` removes; the server merges into its current map.
  usageLimitSources: Schema.optionalKey(
    Schema.Record(UsageLimitSourceId, Schema.NullOr(UsageLimitSourceConfig)),
  ),
  /** Per-entry like `usageLimitSources`; `null` removes a key. */
  sharedKeys: Schema.optionalKey(Schema.Record(SharedKeyId, Schema.NullOr(SharedKey))),
  cursorKeychainUsageEnabled: Schema.optionalKey(Schema.Boolean),
  /** Each entry replaces one model's rates; `null` restores automatic pricing. */
  usagePriceOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(UsageModelPriceOverride)),
  ),
  /** Each entry sets one instance's monthly price; `null` goes back to the list price. */
  usagePlanPrices: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(UsagePlanPrice)),
  ),
  /** Each entry replaces one driver's. Taking one back sets its `by` to now. */
  announcedResets: Schema.optionalKey(Schema.Record(ProviderDriverKind, AnnouncedReset)),
  watchAnnouncedResets: Schema.optionalKey(Schema.Boolean),
  /** Each entry replaces one model's mapping; `null` removes it. */
  usageModelAliases: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(TrimmedNonEmptyString)),
  ),
  remoteLinks: Schema.optionalKey(Schema.Boolean),
  /**
   * Full entries replace one server and `null` removes it. Editors send the full entry for
   * older servers and name the part they changed for servers that can merge it.
   */
  mcpServers: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.NullOr(
        Schema.Struct({
          ...McpServerConfig.fields,
          from: Schema.optionalKey(McpServerName),
          only: Schema.optionalKey(Schema.Literals(["enabled", "transport", "none", "new"])),
        }),
      ),
    ).check(validMcpServerNames),
  ),
  disabledSkills: Schema.optionalKey(DisabledSkills),
  /** Only this skill changed. Older servers still receive the complete list. */
  disabledSkillName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

/** Whether a project's settings override carries any project-owned MCP server command/URL. */
function hasOwnedProjectMcpServer(overrides: ProjectSettingsOverrides | null | undefined): boolean {
  return Object.values(overrides?.mcpServers ?? {}).some(
    (server) => server.transport !== undefined,
  );
}

/**
 * Whether a settings patch creates, modifies, renames, disables, or removes a project-owned MCP
 * server (or replaces/clears a project's `mcpServers` map). Switching an inherited server on or
 * off (`only: "inherited"`, no `from`, and not touching a project-owned server) stays a setting.
 */
function changesProjectMcpServers(
  patch: ServerSettingsPatch,
  current?: Pick<ServerSettings, "projectSettingsOverrides">,
): boolean {
  const overrides = patch.projectSettingsOverrides;
  if (!overrides) return false;
  const entries = Object.entries(overrides);
  if (entries.some(([, entry]) => hasOwnedProjectMcpServer(entry))) return true;
  const keys = patch.projectSettingsOverrideKeys;
  const mcpEdit = patch.projectMcpServerEdit;
  if (keys !== undefined) {
    if (!keys.includes("mcpServers")) return false;
    if (mcpEdit === undefined) return true;
    if (mcpEdit.from !== undefined || mcpEdit.only !== "inherited") return true;
    return entries.some(
      ([projectId]) =>
        current?.projectSettingsOverrides[projectId as ProjectId]?.mcpServers?.[mcpEdit.name]
          ?.transport !== undefined,
    );
  }
  return entries.some(([projectId, entry]) => {
    const saved = current?.projectSettingsOverrides[projectId as ProjectId];
    if (!hasOwnedProjectMcpServer(saved)) return false;
    if (entry === null) return true;
    if (entry?.mcpServers === undefined) return false;
    return Object.entries(saved?.mcpServers ?? {}).some(
      ([name, server]) =>
        server.transport !== undefined &&
        JSON.stringify(entry.mcpServers?.[name]) !== JSON.stringify(server),
    );
  });
}

/** The host runs saved project scripts, some without anyone asking: on worktree creation and on settle. */
function carriesProjectScripts(
  patch: ServerSettingsPatch,
  current?: Pick<ServerSettings, "projectSettingsOverrides" | "projectScriptOverrides">,
): boolean {
  if (patch.defaultProjectScripts !== undefined) return true;
  if (
    Object.entries(patch.projectScriptOverrides ?? {}).some(
      ([projectId, scripts]) =>
        scripts !== null || current?.projectScriptOverrides?.[projectId as ProjectId] !== undefined,
    )
  ) {
    return true;
  }
  const keys = patch.projectSettingsOverrideKeys;
  const entries = Object.entries(patch.projectSettingsOverrides ?? {});
  if (keys !== undefined) {
    return (
      keys.includes("defaultProjectScripts") ||
      entries.some(([, overrides]) => overrides?.defaultProjectScripts !== undefined)
    );
  }
  return entries.some(
    ([projectId, overrides]) =>
      overrides?.defaultProjectScripts !== undefined ||
      current?.projectSettingsOverrides[projectId as ProjectId]?.defaultProjectScripts !==
        undefined,
  );
}

/** A mixed settings patch must be authorized for every configuration domain it changes. */
export function requiredScopesForServerSettingsPatch(
  patch: ServerSettingsPatch,
  current?: Pick<ServerSettings, "projectSettingsOverrides" | "projectScriptOverrides">,
): ReadonlyArray<AuthEnvironmentScope> {
  let changesProviders = false;
  let changesSettings = false;
  let changesAccess = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    // Letting outside agents sign in hands out access, like approving a device.
    if (key === "outsideAgents") changesAccess = true;
    // So does accepting link connections from other computers.
    if (key === "remoteLinks") changesAccess = true;
    if (
      key === "providers" ||
      key === "providerInstances" ||
      key === "usageLimitSources" ||
      key === "sharedKeys" ||
      key === "mcpServers"
    ) {
      changesProviders = true;
    } else {
      changesSettings = true;
    }
  }
  // A project's own server is a command too. Switching an inherited one on or off is a setting.
  if (changesProjectMcpServers(patch, current)) {
    changesProviders = true;
  }
  return [
    ...(changesSettings || !changesProviders ? [AuthSettingsWriteScope] : []),
    ...(changesProviders ? [AuthProvidersManageScope] : []),
    ...(changesAccess ? [AuthAccessWriteScope] : []),
    // Saving a script is choosing a command for the host to run, wherever the patch carries it.
    ...(carriesProjectScripts(patch, current) ? [AuthOrchestrationOperateScope] : []),
  ];
}

/**
 * Project scripts run on the host when a worktree is created or a thread
 * settles, so a project mutation that carries them needs the same grant as
 * saving project scripts through settings, on top of `orchestration:operate`.
 */
export function requiredScopesForProjectMutation(
  mutation: ProjectMutation,
): ReadonlyArray<AuthEnvironmentScope> {
  if (mutation.type === "project.delete" || mutation.scripts === undefined) {
    return [AuthOrchestrationOperateScope];
  }
  return [
    ...new Set([
      AuthOrchestrationOperateScope,
      ...requiredScopesForServerSettingsPatch({ defaultProjectScripts: mutation.scripts }),
    ]),
  ];
}

export const ClientSettingsPatch = Schema.Struct({
  autoModelEnabled: Schema.optionalKey(Schema.Boolean),
  notificationMode: Schema.optionalKey(NotificationMode),
  notificationSoundEvents: Schema.optionalKey(NotificationSoundEvents),
  inAppNotificationsEnabled: Schema.optionalKey(Schema.Boolean),
  menuBarStatusEnabled: Schema.optionalKey(Schema.Boolean),
  keepAwakeWhileWorking: Schema.optionalKey(Schema.Boolean),
  diffColorScheme: Schema.optionalKey(DiffColorScheme),
  chatWidth: Schema.optionalKey(ChatWidth),
  redesignEnabled: Schema.optionalKey(Schema.Boolean),
  screenRecordingPrivacy: Schema.optionalKey(Schema.Boolean),
  newChatDashboardEnabled: Schema.optionalKey(Schema.Boolean),
  chatBackdropEnabled: Schema.optionalKey(Schema.Boolean),
  websiteIconsEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarPeekEnabled: Schema.optionalKey(Schema.Boolean),
  hiddenChatRowDetails: Schema.optionalKey(Schema.Array(Schema.String)),
  chatRowLook: Schema.optionalKey(ChatRowLook),
  loadBalancingEnabled: Schema.optionalKey(Schema.Boolean),
  loadBalancingWeights: Schema.optionalKey(LoadBalancingWeights),
  appearanceContrast: Schema.optionalKey(AppearanceContrast),
  panelAnimationDurationMs: Schema.optionalKey(PanelAnimationDurationMs),
  browserDefaultViewport: Schema.optionalKey(PreviewViewportSetting),
  browserDefaultZoomFactor: Schema.optionalKey(PreviewZoomFactor),
  browserDefaultAppearance: Schema.optionalKey(PreviewAppearancePreference),
  browserRecordingFrameRate: Schema.optionalKey(BrowserRecordingFrameRate),
  browserRecordingShowKeyPresses: Schema.optionalKey(Schema.Boolean),
  browserRecordingShowMousePresses: Schema.optionalKey(Schema.Boolean),
  browserLinkTarget: Schema.optionalKey(BrowserLinkTarget),
  browserAutoShowFloatingPreview: Schema.optionalKey(Schema.Boolean),
  browserProfiles: Schema.optionalKey(Schema.Array(BrowserProfile)),
  browserDefaultProfileId: Schema.optionalKey(BrowserProfileId),
  confirmQuit: Schema.optionalKey(QuitConfirmationMode),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  confirmThreadUnpin: Schema.optionalKey(Schema.Boolean),
  diffFilesCollapsed: Schema.optionalKey(Schema.Boolean),
  diffIgnoreWhitespace: Schema.optionalKey(Schema.Boolean),
  diffLayout: Schema.optionalKey(DiffLayout),
  environmentIdentificationMode: Schema.optionalKey(EnvironmentIdentificationMode),
  glassOpacity: Schema.optionalKey(GlassOpacity),
  onboardingCompletedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fontSizeInterface: Schema.optionalKey(InterfaceFontSize),
  fontSizePrompt: Schema.optionalKey(PromptFontSize),
  fontSizeCode: Schema.optionalKey(CodeFontSize),
  fontSizeTerminal: Schema.optionalKey(TerminalFontSize),
  fontFamilyCode: Schema.optionalKey(FontFamilyPreference),
  fontFamilyComposer: Schema.optionalKey(FontFamilyPreference),
  fontFamilySans: Schema.optionalKey(FontFamilyPreference),
  fontFamilyTerminal: Schema.optionalKey(FontFamilyPreference),
  fontSmoothing: Schema.optionalKey(Schema.Boolean),
  persistComposerContextStrip: Schema.optionalKey(Schema.Boolean),
  sharedPanelWidth: Schema.optionalKey(Schema.Boolean),
  favorites: Schema.optionalKey(ModelFavorites),
  providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
  pullRequestMergeMethodOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, PullRequestMergeMethod),
  ),
  pullRequestLinksOpenInApp: Schema.optionalKey(Schema.Boolean),
  planModeEnabled: Schema.optionalKey(Schema.Boolean),
  contextWindowMeterEnabled: Schema.optionalKey(Schema.Boolean),
  composerCollapseOnScroll: Schema.optionalKey(Schema.Boolean),
  composerRichTextEnabled: Schema.optionalKey(Schema.Boolean),
  composerAutocorrectEnabled: Schema.optionalKey(Schema.Boolean),
  sendShortcut: Schema.optionalKey(Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"])),
  followUpBehavior: Schema.optionalKey(Schema.Literals(["queue", "steer"])),
  proactivePanelsEnabled: Schema.optionalKey(Schema.Boolean),
  showSkillsInSlashMenu: Schema.optionalKey(Schema.Boolean),
  legacySidebarEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarWorkingShelfEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  snapShotEnabled: Schema.optionalKey(Schema.Boolean),
  snapShotIncludeAccessibility: Schema.optionalKey(Schema.Boolean),
  snapShotShortcut: Schema.optionalKey(SnapShotShortcut),
  snapShotPlaySound: Schema.optionalKey(Schema.Boolean),
  snapShotSound: Schema.optionalKey(SnapShotSound),
  snapShotFlash: Schema.optionalKey(Schema.Boolean),
  snapShotAnimations: Schema.optionalKey(Schema.Boolean),
  wordWrap: Schema.optionalKey(Schema.Boolean),
  casualVoice: Schema.optionalKey(Schema.Boolean),
  workflowsBeta: Schema.optionalKey(Schema.Boolean),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
