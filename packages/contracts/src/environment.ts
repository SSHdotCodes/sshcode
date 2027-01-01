import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleOptional,
  ProjectId,
  StoredWord,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Wire version for orchestration snapshots, streams, commands, and RPC payloads. */
export const ORCHESTRATION_PROTOCOL_VERSION = 2;
export const ORCHESTRATION_PROTOCOL_VERSION_TEXT = "2";
export const ORCHESTRATION_PROTOCOL_QUERY_PARAM = "orchestrationProtocol";
export const ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";

/**
 * Asks the server to compress WebSocket messages itself, for a client whose
 * WebSocket cannot negotiate permessage-deflate (React Native's on iOS). Large
 * messages then arrive as binary frames of raw deflate; small ones stay text.
 * A server that does not know the parameter sends text, which still decodes.
 */
export const WS_MESSAGE_COMPRESSION_QUERY_PARAM = "messageCompression";
export const WS_MESSAGE_COMPRESSION_DEFLATE_RAW = "deflate-raw";
/** Raw-deflate messages split into independent WebSocket messages for receive progress.
 * Each part starts with big-endian uint32 magic, total compressed bytes, and offset.
 * Parts are ordered; text/control messages may be interleaved. Older hosts ignore framing.
 */
export const WS_MESSAGE_FRAMING_QUERY_PARAM = "messageFraming";
export const WS_MESSAGE_FRAMING_CHUNKS_V1 = "chunks-v1";
export const WS_MESSAGE_CHUNK_MAGIC = 0x54334331;
export const WS_MESSAGE_CHUNK_HEADER_BYTES = 12;
export const WS_MESSAGE_CHUNK_BYTES = 8192;
export const WS_MESSAGE_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const WS_MESSAGE_MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

export const ExecutionEnvironmentPlatformOs = Schema.Literals([
  "darwin",
  "linux",
  "windows",
  "unknown",
]);
export type ExecutionEnvironmentPlatformOs = typeof ExecutionEnvironmentPlatformOs.Type;

export const ExecutionEnvironmentPlatformArch = Schema.Literals(["arm64", "x64", "other"]);
export type ExecutionEnvironmentPlatformArch = typeof ExecutionEnvironmentPlatformArch.Type;

/**
 * The curated set of machine shapes and OS identities an environment can wear as its icon.
 * Servers detect one from the hardware they run on (`platform.machine`), and
 * the `environmentIcon` server setting lets a user pick one instead.
 */
export const ENVIRONMENT_MACHINE_KINDS = [
  "server",
  "cloud",
  "linux",
  "desktop",
  "laptop",
  "mac-mini",
  "mac-studio",
] as const;
export const EnvironmentMachineKind = Schema.Literals(ENVIRONMENT_MACHINE_KINDS);
export type EnvironmentMachineKind = typeof EnvironmentMachineKind.Type;
export const isEnvironmentMachineKind = Schema.is(EnvironmentMachineKind);

export const ExecutionEnvironmentPlatform = Schema.Struct({
  // A newer server may name one this build does not know.
  os: StoredWord(ExecutionEnvironmentPlatformOs, "unknown"),
  arch: StoredWord(ExecutionEnvironmentPlatformArch, "other"),
  /** Hardware shape detected at startup. Absent when the host gives no usable
      signal (containers, Windows, unknown DMI), on servers that predate it, or
      when a newer server names a kind this build cannot draw. */
  machine: ForwardCompatibleOptional(EnvironmentMachineKind),
});

/**
 * Where a new thread runs: the project's current checkout ("local") or a
 * fresh git worktree ("worktree"). Lives here (not settings.ts) so
 * orchestration contracts can reference it without an import cycle.
 */
export const ThreadEnvMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvMode = typeof ThreadEnvMode.Type;

/**
 * How a new worktree populates git submodules: every nested level, only the
 * ones this repository declares, or not at all.
 */
export const WorktreeSubmodules = Schema.Literals(["recursive", "top-level", "none"]);
export type WorktreeSubmodules = typeof WorktreeSubmodules.Type;
export type ExecutionEnvironmentPlatform = typeof ExecutionEnvironmentPlatform.Type;

/** How a server can replace itself with another version when asked over RPC.
    New servers only advertise the stable launcher-backed "boot-service" path;
    "respawn" remains decodable for compatibility with older servers.
    "desktop-app" means the supervising desktop app updated and relaunched
    itself, bringing the server back with it. */
export const ServerSelfUpdateMethod = Schema.Literals(["boot-service", "respawn", "desktop-app"]);
export type ServerSelfUpdateMethod = typeof ServerSelfUpdateMethod.Type;

/** Proven ownership for a manual update; unknown installs omit this descriptor. */
export const ServerInstallation = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["npx", "pnpm-dlx", "bunx"]) }),
  Schema.Struct({ kind: Schema.Literal("npm-global"), prefix: TrimmedNonEmptyString }),
]);
export type ServerInstallation = typeof ServerInstallation.Type;

/** What update path a client should offer for a server: one of the RPC
    self-update methods above, or "desktop-managed" when the backend's
    version belongs to the SSHCode desktop app supervising it — updating the
    app on that machine is the only way to update the server. */
export const ServerSelfUpdateCapability = Schema.Literals([
  "boot-service",
  "respawn",
  "desktop-managed",
]);
export type ServerSelfUpdateCapability = typeof ServerSelfUpdateCapability.Type;

export const ExecutionEnvironmentCapabilities = Schema.Struct({
  repositoryIdentity: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  connectionProbe: Schema.optionalKey(Schema.Boolean),
  /** Missing on older servers, which still accept inline image attachments. */
  attachmentUploads: Schema.optionalKey(Schema.Boolean),
  autoModelFeedback: Schema.optionalKey(Schema.Boolean),
  /** The owner's Auto switch lives in this server's settings (`autoModelEnabled`). */
  autoModelSwitch: Schema.optionalKey(Schema.Boolean),
  /** Server can pick a new chat's model itself (`autoModel` on a launch). Absent without a
      model router, so clients then offer no Auto. */
  autoModelRouting: Schema.optionalKey(Schema.Boolean),
  /** Holds and merges the choices the owner's devices share (`sharedChoices` in settings). */
  sharedChoices: Schema.optionalKey(Schema.Boolean),
  /** Uploaded files may accompany question answers. */
  questionAttachments: Schema.optionalKey(Schema.Boolean),
  /** Accepts `thread.user-input.keep-open` while the user works on a question. */
  questionKeepOpen: Schema.optionalKey(Schema.Boolean),
  /** Missing on servers that only accept image attachments. */
  fileAttachments: Schema.optionalKey(
    Schema.Struct({
      maxUploadBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    }),
  ),
  /** Server exposes the pull-request list, detail, activity, diff, and mutation APIs. Absent on
      servers from before the pull-request workspace shipped, so clients must not probe them. */
  pullRequests: Schema.optionalKey(Schema.Boolean),
  pullRequestChecks: Schema.optionalKey(Schema.Boolean),
  /** Server understands canonical inline context links plus their message context records.
      Absent on servers from before inline context shipped, which drop the records and forward
      the links as literal text -- so a client must serialize context the legacy way for them. */
  inlineMessageContext: Schema.optionalKey(Schema.Boolean),
  /** Server rejects required worktrees instead of falling back to the project checkout. */
  requiredWorktreeBootstrap: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.settle / thread.unsettle commands. Absent on
      pre-settlement servers, so clients treat missing as unsupported and
      never send the commands under version skew. */
  threadSettlement: Schema.optionalKey(Schema.Boolean),
  /** Server evaluates merge and inactivity settlement without a client. */
  threadAutoSettlement: Schema.optionalKey(Schema.Boolean),
  /** Server runs Settings > Bots (bots.subscribe / bots.mutate). Absent on older servers, which
      would drop the connection on those calls, so clients hide Bots for them. */
  bots: Schema.optionalKey(Schema.Boolean),
  /** Checks the archive time, bot fields and workflow version with the action itself. */
  checkedEdits: Schema.optionalKey(Schema.Boolean),
  /** Checks the settlement time when undoing a settle. */
  checkedSettleUndo: Schema.optionalKey(Schema.Boolean),
  storageCleanup: Schema.optionalKey(Schema.Boolean),
  worktreeKeptPaths: Schema.optionalKey(Schema.Boolean),
  /** Answers `server.getStorageUse`. */
  storageUse: Schema.optionalKey(Schema.Boolean),
  /** Answers `tools.checkMcpServer`. */
  mcpServerCheck: Schema.optionalKey(Schema.Boolean),
  storageCleanupRun: Schema.optionalKey(Schema.Boolean),
  storageMaintenance: Schema.optionalKey(Schema.Boolean),
  /** Server checks OTLP endpoints for the telemetry export settings. */
  otlpEndpointCheck: Schema.optionalKey(Schema.Boolean),
  projectWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  settledWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  /** Server honors the `worktreesDirectory` setting. */
  worktreesDirectory: Schema.optionalKey(Schema.Boolean),
  /** Server can exclude PR-linked threads from inactivity settlement. */
  threadAutoSettlementScope: Schema.optionalKey(Schema.Boolean),
  /** Server persists the opt-in for continuing interrupted threads after restarts. */
  threadRestartContinuation: Schema.optionalKey(Schema.Boolean),
  /** Server resolves `projectSettingsOverrides`; older servers ignore the key. */
  projectSettingsOverrides: Schema.optionalKey(Schema.Boolean),
  /** Server resolves a project's `providerInstances` override entry. Older
      servers decode the key away (unknown fields are stripped, not
      rejected), so the per-project provider switch would silently do
      nothing; clients hide it instead of sending a patch that goes nowhere. */
  projectProviderInstanceOverrides: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.snooze / thread.unsnooze commands. Same
      version-skew contract as threadSettlement. */
  threadSnooze: Schema.optionalKey(Schema.Boolean),
  /** Server streams themes an environment publishes. Absent on servers from
      before environment themes shipped, which never emit the events -- so a
      client reconnecting to one must drop published themes rather than keep
      showing a set nothing will ever update. */
  environmentThemes: Schema.optionalKey(Schema.Boolean),
  /** Server streams quota from configured usage-limit sources. Same
      version-skew contract as environmentThemes. */
  usageLimitSources: Schema.optionalKey(Schema.Boolean),
  usageContributors: Schema.optionalKey(Schema.Boolean),
  /** The server can sum up a year for Wrapped. */
  wrapped: Schema.optionalKey(Schema.Boolean),
  threadCatchUp: Schema.optionalKey(Schema.Boolean),
  terminalHandoff: Schema.optionalKey(Schema.Boolean),
  claudeRemoteControl: Schema.optionalKey(Schema.Boolean),
  /** The server persists account tip dismissal in thread metadata. */
  threadAccountTipDismissal: Schema.optionalKey(Schema.Boolean),
  /** Server persists custom model rates and applies them to usage summaries. */
  usagePriceOverrides: Schema.optionalKey(Schema.Boolean),
  /** Server persists model mappings and folds mapped usage into the target model. */
  usageModelAliases: Schema.optionalKey(Schema.Boolean),
  /** Server can take back the last commit nobody else has (vcs.undoCommit). */
  vcsUndoCommit: Schema.optionalKey(Schema.Boolean),
  /** Server keeps chat tabs (chatTabs.command, `chatTab` on thread shells). */
  chatTabs: Schema.optionalKey(Schema.Boolean),
  /** Server persists model comparisons and can settle the other members. */
  modelComparisons: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.pin / thread.unpin commands. Same
      version-skew contract as threadSettlement. */
  threadPinning: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.pin.reorder (and orderKey on thread.pin).
      Same version-skew contract as threadSettlement. */
  threadPinReorder: Schema.optionalKey(Schema.Boolean),
  /** Server persists manual Active order through thread.active.reorder. */
  threadActiveReorder: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.auto-settle.set (per-thread auto-settle off).
      Same version-skew contract as threadSettlement. */
  threadAutoSettleOptOut: Schema.optionalKey(Schema.Boolean),
  /** Server keeps notificationsMuted on chats, sends no phone alerts from muted ones, and
      carries it in moves. Same version-skew contract as threadSettlement. */
  threadNotificationMute: Schema.optionalKey(Schema.Boolean),
  /** Server understands regenerateTitle on thread.meta.update. Absent on
      older servers, so clients hide the action instead of sending it. */
  threadTitleRegeneration: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.visit / thread.mark-unread commands and
      projects lastVisitedAt on thread shells. Same version-skew contract as
      threadSettlement: clients keep their local visited state against
      servers that lack this. */
  threadVisitedTracking: Schema.optionalKey(Schema.Boolean),
  /** Server persists a pull request reference on thread.meta.update. */
  threadPullRequestLinking: Schema.optionalKey(Schema.Boolean),
  threadLinks: Schema.optionalKey(Schema.Boolean),
  /** Server accepts threadLinks.remote and projects remote link state on thread shells. */
  threadLinksRemote: Schema.optionalKey(Schema.Boolean),
  /** Can grant write access and undo edits made through Link. */
  threadLinksWrite: Schema.optionalKey(Schema.Boolean),
  /** Whether this server can make link invites now; read beside `threadLinksRemote`. */
  threadLinksRemoteInvites: ForwardCompatibleOptional(
    Schema.Literals(["ok", "no-guest-address", "encryption-required"]),
  ),
  /** Server resolves message delivery and model-selection context and validates
      identified rollback readiness. Clients retain projection-based command
      shaping and validation when this is absent. */
  serverResolvedCommandContext: Schema.optionalKey(Schema.Boolean),
  threadPullRequests: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.pull-request.watch and wakes agents on pull request changes. */
  threadPullRequestWatch: Schema.optionalKey(Schema.Boolean),
  pullRequestStackActions: Schema.optionalKey(Schema.Boolean),
  /** The update path clients should offer for this server. Absent on
      servers that must be relaunched manually (dev checkouts, Windows
      foreground runs, pre-update servers). */
  serverSelfUpdate: ForwardCompatibleOptional(ServerSelfUpdateCapability),
  /** Manual commands must update this install, not the host's default global prefix. */
  serverInstallation: ForwardCompatibleOptional(ServerInstallation),
  /** Server can stream self-update progress before acknowledging the
      restart. Clients fall back to server.updateServer when absent. */
  serverSelfUpdateProgress: Schema.optionalKey(Schema.Boolean),
  /** Server can durably mark running provider turns before a self-update and
      continue them after the replacement process starts. */
  serverUpdateThreadContinuation: Schema.optionalKey(Schema.Boolean),
  /** Agent-activity publishes (push notifications and Live Activities)
      currently leave this environment: the publish opt-in is enabled and the
      relay link credentials exist. Clients skip seeding a Live Activity when
      this is false — no update would ever repaint it. Absent on older
      servers, which may still publish, so only an explicit false skips. */
  agentActivityPublishing: Schema.optionalKey(Schema.Boolean),
  /** Server runs repository clones for new projects in the background and
      streams their progress (`projectClone.*`, `subscribeProjectClones`).
      Absent on older servers, where clients must clone with the blocking
      `sourceControl.cloneRepository` call instead. */
  projectCloneTracking: Schema.optionalKey(Schema.Boolean),
  /** Server detects `platform.machine` and persists the `environmentIcon`
      setting. Older servers drop the key on write, so clients show the
      picker inert rather than offering a choice that would never stick. */
  environmentIcon: Schema.optionalKey(Schema.Boolean),
  /** The desktop app supervising this server can be driven over RPC:
      server.updateServer runs its check -> download -> relaunch. Absent on
      desktop servers whose app predates the remote trigger, where clients
      must keep telling the user to update the app on that machine. */
  desktopAppUpdate: Schema.optionalKey(Schema.Boolean),
  /** Server answers orchestration.subscribeCommandOutput. Absent on older servers,
      which never send command output, so clients must not subscribe. */
  commandOutputStreaming: Schema.optionalKey(Schema.Boolean),
  /** Server hosts preview tabs in its own headless Chromium (`runtime:
      "server"`) and streams them over `/api/preview-stream`. Clients
      without a local browser runtime open server tabs here. */
  serverBrowser: Schema.optionalKey(Schema.Boolean),
  /** This connection may do owner-only actions such as releasing saved keys (a direct owner
      connection, not T3 Connect or an encrypted link). Absent on older servers. */
  directOwnerConnection: Schema.optionalKey(Schema.Boolean),
  /** This computer receives the owner's phone from a primary Mac (`ownerPhones.sync`), never by a
      code of its own. Absent on computers that manage their own phone list. */
  ownerPhoneSync: Schema.optionalKey(Schema.Boolean),
  /** A git action goes on when its client disconnects, and the client can ask for it again
      (`GitRunStackedActionInput.resume`). Older servers stop it, and would run it twice. */
  gitActionResume: Schema.optionalKey(Schema.Boolean),
  /** Checks the proposed commit against reviewedPaths before committing all files. */
  gitReviewedPaths: Schema.optionalKey(Schema.Boolean),
  /** A commit can finish a merge even when the resulting tree is unchanged. */
  gitEmptyMerge: Schema.optionalKey(Schema.Boolean),
  /** Server keeps its host awake while runs are active (`keepAwakeWhileAgentsWork`). Absent on
      desktop-hosted servers, whose app keeps the computer awake itself. */
  serverKeepAwake: Schema.optionalKey(Schema.Boolean),
  /** Server takes an existing login inside the encrypted socket's handshake (`/api/e2e/ws`,
      session mode), so a client with no enrolled key still encrypts end to end. Absent on older
      servers and when the server's `e2eSocket` setting is off: clients connect as before. */
  e2eSession: Schema.optionalKey(Schema.Boolean),
});
export type ExecutionEnvironmentCapabilities = typeof ExecutionEnvironmentCapabilities.Type;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  /** Absent on hosts from before explicit orchestration protocol negotiation. */
  orchestrationProtocolVersion: Schema.optionalKey(Schema.Int),
  capabilities: ExecutionEnvironmentCapabilities,
});
export type ExecutionEnvironmentDescriptor = typeof ExecutionEnvironmentDescriptor.Type;

export const RepositoryIdentityLocator = Schema.Struct({
  source: Schema.Literal("git-remote"),
  remoteName: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
});
export type RepositoryIdentityLocator = typeof RepositoryIdentityLocator.Type;

/**
 * The checkout's own remote when it names a different repository than the canonical one, such as
 * a fork that tracks its upstream. Clients group and label by it so a fork stays distinct from the
 * repository it forked, while pull request features keep the canonical identity.
 */
export const RepositoryOrigin = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RepositoryOrigin = typeof RepositoryOrigin.Type;

export const RepositoryIdentity = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  locator: RepositoryIdentityLocator,
  /** Repository browser URL resolved from the server's configured hosting account. */
  webUrl: Schema.optionalKey(TrimmedNonEmptyString),
  rootPath: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  owner: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
  origin: Schema.optionalKey(RepositoryOrigin),
});
export type RepositoryIdentity = typeof RepositoryIdentity.Type;

/** Key clients group checkouts by: a fork's own remote, otherwise the canonical repository. */
export function repositoryGroupingKeyOf(identity: RepositoryIdentity): string {
  return identity.origin?.canonicalKey ?? identity.canonicalKey;
}

/** Label clients show for a checkout's repository, matching `repositoryGroupingKeyOf`. */
export function repositoryGroupingDisplayNameOf(identity: RepositoryIdentity): string | undefined {
  return identity.origin
    ? (identity.origin.displayName ?? identity.origin.canonicalKey)
    : identity.displayName;
}

export const ScopedProjectRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type ScopedProjectRef = typeof ScopedProjectRef.Type;

export const ScopedThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadRef = typeof ScopedThreadRef.Type;
