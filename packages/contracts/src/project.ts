import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ChatAttachmentId, PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES } from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  ClientRequestId,
  CommandId,
  ExactPath,
  ForwardCompatibleUnion,
  isUnknownUnionMember,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
  TrimmedString,
  type UnknownUnionMember,
} from "./baseSchemas.ts";

const PROJECT_SEARCH_ENTRIES_MAX_LIMIT = 200;
const PROJECT_SEARCH_CONTENTS_MAX_LIMIT = 500;
// As long as a path can be on Linux. A Mac stops at 1024.
const PROJECT_FILE_PATH_MAX_LENGTH = 4096;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  /** Run in the thread's worktree each time the thread settles. */
  runOnSettle: Schema.optional(Schema.Boolean),
  /** Start the agent while setup runs unless explicitly disabled. */
  async: Schema.optional(Schema.Boolean),
  previewUrl: Schema.optional(TrimmedNonEmptyString),
  autoOpenPreview: Schema.optional(Schema.Boolean),
});
export type ProjectScript = typeof ProjectScript.Type;

export const ProjectIconColor = Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);
export type ProjectIconColor = typeof ProjectIconColor.Type;

const ProjectLucideIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);

const ProjectEmoji = TrimmedNonEmptyString.check(Schema.isMaxLength(32));

// Grapheme-count validation belongs to the server command boundary, not snapshot decoding.
export const ProjectMonogramText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u),
);

const ProjectLucideIcon = Schema.Struct({
  kind: Schema.Literal("lucide"),
  name: ProjectLucideIconName,
  color: ProjectIconColor,
});
const ProjectEmojiIcon = Schema.Struct({
  kind: Schema.Literal("emoji"),
  emoji: ProjectEmoji,
});
const ProjectMonogramIcon = Schema.Struct({
  kind: Schema.Literal("monogram"),
  text: ProjectMonogramText,
  color: ProjectIconColor,
});
/** A workspace-relative image a project may use as its favicon. */
export const ProjectFaviconPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(1024),
  Schema.isPattern(/\.(?:avif|gif|icns|ico|jpe?g|png|svg|webp)$/i),
);
export type ProjectFaviconPath = typeof ProjectFaviconPath.Type;

/** A project's chosen icon, as clients set it. */
export const ProjectIconOverride = Schema.Union([
  ProjectLucideIcon,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
]);
export type ProjectIconOverride = typeof ProjectIconOverride.Type;

/**
 * Before v2, servers sent a monogram as a lucide icon carrying its text, so
 * older clients showed a folder. Icons stored then, and v2 servers released
 * before this change, still use that shape; it is read here, never written.
 */
const ProjectLucideIconWithLegacyMonogram = Schema.Struct({
  ...ProjectLucideIcon.fields,
  monogramText: Schema.optional(ProjectMonogramText),
  monogram: Schema.optional(ProjectMonogramText),
});
const projectIconMembers = [
  ProjectLucideIconWithLegacyMonogram,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
] as const;
type ProjectIconMember = (typeof projectIconMembers)[number]["Type"];

const fromLegacyMonogram = (icon: ProjectIconMember): ProjectIconOverride => {
  if (icon.kind !== "lucide") return icon;
  const text = icon.monogramText ?? icon.monogram;
  return text === undefined
    ? { kind: "lucide", name: icon.name, color: icon.color }
    : { kind: "monogram", text, color: icon.color };
};

/** An icon the server stores; it reads legacy monograms and writes the plain shape. */
export const StoredProjectIcon = Schema.Union(projectIconMembers).pipe(
  Schema.decodeTo(
    Schema.toType(ProjectIconOverride),
    SchemaTransformation.transform<ProjectIconOverride, ProjectIconMember>({
      decode: fromLegacyMonogram,
      encode: (icon) => icon,
    }),
  ),
);

/**
 * An icon as clients receive it. A kind from a newer server decodes as no
 * override, so the client shows the project's default icon.
 */
export const ReceivedProjectIcon = ForwardCompatibleUnion(projectIconMembers, "kind").pipe(
  Schema.decodeTo(
    Schema.NullOr(Schema.toType(ProjectIconOverride)),
    SchemaTransformation.transform<
      ProjectIconOverride | null,
      ProjectIconMember | UnknownUnionMember<"kind">
    >({
      decode: (icon) => (isUnknownUnionMember(icon) ? null : fromLegacyMonogram(icon)),
      encode: (icon) => icon as ProjectIconMember,
    }),
  ),
);

export const Project = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  faviconPath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  autoPull: Schema.optional(Schema.Boolean),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type Project = typeof Project.Type;

export const ProjectSnapshot = Schema.Struct({
  projects: Schema.Array(Project),
  updatedAt: IsoDateTime,
});
export type ProjectSnapshot = typeof ProjectSnapshot.Type;

export const ProjectCreatePayload = Schema.Struct({
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
});
export type ProjectCreatePayload = typeof ProjectCreatePayload.Type;

export const ProjectUpdatePayload = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  autoPull: Schema.optional(Schema.Boolean),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  faviconPath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
});
export type ProjectUpdatePayload = typeof ProjectUpdatePayload.Type;

export const ProjectMutation = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("project.create"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectCreatePayload.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("project.update"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("project.delete"),
    commandId: CommandId,
    projectId: ProjectId,
    force: Schema.optional(Schema.Boolean),
  }),
]);
export type ProjectMutation = typeof ProjectMutation.Type;

export class ProjectMutationError extends Schema.TaggedError<ProjectMutationError>()(
  "ProjectMutationError",
  {
    commandId: CommandId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProjectEntryKind = Schema.Literals(["file", "directory"]);
export type ProjectEntryKind = typeof ProjectEntryKind.Type;

export const ProjectSearchEntriesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  // An empty query is a bounded browse: the index returns frecency-ordered
  // entries, which the file picker uses for its initial results.
  query: TrimmedString.check(Schema.isMaxLength(256)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_ENTRIES_MAX_LIMIT)),
  kind: Schema.optional(ProjectEntryKind),
  imageOnly: Schema.optional(Schema.Boolean),
});
export type ProjectSearchEntriesInput = typeof ProjectSearchEntriesInput.Type;

export const ProjectEntry = Schema.Struct({
  path: ExactPath,
  kind: ProjectEntryKind,
  ignored: Schema.optional(Schema.Boolean),
});
export type ProjectEntry = typeof ProjectEntry.Type;

export const ProjectSearchEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
});
export type ProjectSearchEntriesResult = typeof ProjectSearchEntriesResult.Type;

export const PROJECT_FILE_FILTER_MAX_LENGTH = 256;
const FilePatterns = Schema.String.check(Schema.isMaxLength(PROJECT_FILE_FILTER_MAX_LENGTH));

export const ProjectSearchContentsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  // Whitespace is significant in content queries (" foo", regex trailing
  // spaces), so the query is deliberately not trimmed on the wire.
  query: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_CONTENTS_MAX_LIMIT)),
  caseSensitive: Schema.Boolean,
  wholeWord: Schema.Boolean,
  useRegex: Schema.Boolean,
  fileFilters: Schema.optional(Schema.Struct({ include: FilePatterns, exclude: FilePatterns })),
});
export type ProjectSearchContentsInput = typeof ProjectSearchContentsInput.Type;

export const ProjectContentMatchRange = Schema.Struct({
  start: NonNegativeInt,
  end: NonNegativeInt,
});
export type ProjectContentMatchRange = typeof ProjectContentMatchRange.Type;

export const ProjectContentMatch = Schema.Struct({
  path: ExactPath,
  lineNumber: PositiveInt,
  lineContent: Schema.String,
  matchRanges: Schema.Array(ProjectContentMatchRange),
});
export type ProjectContentMatch = typeof ProjectContentMatch.Type;

export const ProjectSearchContentsResult = Schema.Struct({
  matches: Schema.Array(ProjectContentMatch),
  truncated: Schema.Boolean,
  // An older computer can accept the request but ignore the new fields.
  fileFiltersApplied: Schema.optional(Schema.Literal(true)),
  regexFallbackError: Schema.optional(Schema.String),
});
export type ProjectSearchContentsResult = typeof ProjectSearchContentsResult.Type;

export const ProjectListEntriesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  // Present for immediate filesystem children, including ignored entries; empty means root.
  // Omitted preserves the indexed recursive listing used by older clients.
  directoryPath: Schema.optional(Schema.String),
});
export type ProjectListEntriesInput = typeof ProjectListEntriesInput.Type;

export const ProjectListEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
});
export type ProjectListEntriesResult = typeof ProjectListEntriesResult.Type;

export const ProjectEntriesFailure = Schema.Literals([
  "workspace_root_not_found",
  "workspace_root_create_failed",
  "workspace_root_stat_failed",
  "workspace_root_not_directory",
  "search_index_create_failed",
  "search_index_scan_timed_out",
  "search_index_search_failed",
  "directory_list_failed",
]);
export type ProjectEntriesFailure = typeof ProjectEntriesFailure.Type;

type ProjectEntriesFailureContext = {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
  readonly cause?: unknown;
};

/** What a person reads when a project's folder cannot be opened, listed or searched. */
export function projectFolderFailureMessage(
  failure: ProjectEntriesFailure,
  folder: string,
): string {
  switch (failure) {
    case "workspace_root_not_found":
      return `The folder ${folder} does not exist. Check the path, or whether the folder was moved.`;
    case "workspace_root_create_failed":
      return `The folder ${folder} could not be created. Check that SSHCode is allowed to write there.`;
    case "workspace_root_stat_failed":
    case "directory_list_failed":
      return `The folder ${folder} could not be opened. Check that it is there and that SSHCode is allowed to read it.`;
    case "workspace_root_not_directory":
      return `${folder} is not a folder.`;
    case "search_index_scan_timed_out":
      return `Reading the files in ${folder} took too long. Try again in a moment.`;
    case "search_index_create_failed":
    case "search_index_search_failed":
      return `The files in ${folder} could not be searched. Try again.`;
  }
}

function decodedProjectErrorMessage(props: object): string | undefined {
  if (!("message" in props)) return undefined;
  return typeof props.message === "string" ? props.message : undefined;
}

export class ProjectSearchEntriesError extends Schema.TaggedError<ProjectSearchEntriesError>()(
  "ProjectSearchEntriesError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    queryLength: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // The structured fields are optional on the wire so newer peers can decode legacy message-only
  // failures. New application code must provide them through this constructor.
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ?? projectFolderFailureMessage(props.failure, props.cwd),
    } as any);
  }
}

export class ProjectSearchContentsError extends Schema.TaggedError<ProjectSearchContentsError>()(
  "ProjectSearchContentsError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    queryLength: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ?? projectFolderFailureMessage(props.failure, props.cwd),
    } as any);
  }
}

export class ProjectListEntriesError extends Schema.TaggedError<ProjectListEntriesError>()(
  "ProjectListEntriesError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: ProjectEntriesFailureContext & { readonly cwd: string }) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ?? projectFolderFailureMessage(props.failure, props.cwd),
    } as any);
  }
}

export const ProjectReadFileInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** A save conflict needs to identify the entire file, even beyond the preview. */
  includeTruncatedRevision: Schema.optionalKey(Schema.Literal(true)),
  /** This client shows text stored in another encoding, and never saves over it. */
  anyEncoding: Schema.optionalKey(Schema.Literal(true)),
  // Workspace-relative, or an absolute host path for a file outside the
  // workspace. Only workspace-relative paths can be written back.
  relativePath: ExactPath.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
});
export type ProjectReadFileInput = typeof ProjectReadFileInput.Type;

/** Names a file's exact contents. Older servers do not send it. */
export const ProjectFileRevision = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const ProjectReadFileResult = Schema.Struct({
  relativePath: ExactPath,
  contents: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  revision: Schema.optionalKey(ProjectFileRevision),
  /** Set when the file is not plain UTF-8, such as "UTF-16". Saving the contents would change it. */
  encoding: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProjectReadFileResult = typeof ProjectReadFileResult.Type;

export const ProjectFileFailure = Schema.Literals([
  "workspace_path_outside_root",
  "resolved_path_outside_root",
  "path_not_file",
  "binary_file",
  /** A write named the revision it builds on, and the file no longer has it. */
  "file_changed",
  "operation_failed",
]);
export type ProjectFileFailure = typeof ProjectFileFailure.Type;

export const ProjectFileOperation = Schema.Literals([
  "realpath-workspace-root",
  "realpath-target",
  "open",
  "stat",
  "read",
  "close",
  "make-directory",
  "write-file",
]);
export type ProjectFileOperation = typeof ProjectFileOperation.Type;

type ProjectFileFailureContext = {
  readonly cwd: string;
  readonly relativePath: string;
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
  readonly cause?: unknown;
};

/** What a person reads instead of a file that cannot be opened. */
export function projectFileReadFailureMessage(
  failure: ProjectFileFailure,
  operation: ProjectFileOperation | undefined,
): string {
  switch (failure) {
    case "path_not_file":
      return "This is a folder or a special file, so it cannot be opened here.";
    case "binary_file":
      return "This is not a text file, so it cannot be shown as text.";
    case "workspace_path_outside_root":
      return "This file is outside the project's folder.";
    case "resolved_path_outside_root":
      return "This is a link to a file outside the project's folder.";
    case "file_changed":
      return "This file changed while it was read. Try again.";
    case "operation_failed":
      return operation === "realpath-workspace-root"
        ? "The project's folder could not be opened. It may have been moved or deleted."
        : "This file could not be read. It may be gone, or SSHCode is not allowed to read it.";
  }
}

/** What a person reads when a file was not saved. */
function projectFileWriteFailureMessage(
  failure: ProjectFileFailure,
  operation: ProjectFileOperation | undefined,
): string {
  switch (failure) {
    case "path_not_file":
      return "There is a folder or a special file with this name. Choose another name.";
    case "binary_file":
      return "This is not a text file, so it cannot be saved as text.";
    case "workspace_path_outside_root":
      return "This place is outside the project's folder. Choose one inside it.";
    case "resolved_path_outside_root":
      return "This is a link to a place outside the project's folder. Choose one inside it.";
    case "file_changed":
      return "This file was changed since you opened it, so it was not saved over.";
    case "operation_failed":
      return operation === "realpath-workspace-root"
        ? "The project's folder could not be opened. It may have been moved or deleted."
        : "The file could not be saved. Check that the disk is not full and that SSHCode is allowed to write there.";
  }
}

export class ProjectReadFileError extends Schema.TaggedError<ProjectReadFileError>()(
  "ProjectReadFileError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    relativePath: Schema.optional(TrimmedNonEmptyString),
    failure: Schema.optional(ProjectFileFailure),
    resolvedPath: Schema.optional(TrimmedNonEmptyString),
    resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
    operation: Schema.optional(ProjectFileOperation),
    operationPath: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        projectFileReadFailureMessage(props.failure, props.operation),
    } as any);
  }
}

const projectWriteTarget = {
  cwd: TrimmedNonEmptyString,
  relativePath: ExactPath.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
  /** Write only while the file still has this revision, so nobody else's change is lost. */
  ifRevision: Schema.optionalKey(ProjectFileRevision),
};

export const ProjectWriteFileInput = Schema.Struct({
  ...projectWriteTarget,
  contents: Schema.String,
  /** Recreate a deleted file only if nothing else has taken its place. */
  createOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type ProjectWriteFileInput = typeof ProjectWriteFileInput.Type;

/** A finished upload, or null for an empty file. Create only unless replacing a known revision. */
export const ProjectSaveFileInput = Schema.Union([
  ProjectWriteFileInput,
  Schema.Struct({
    ...projectWriteTarget,
    /** After a lost reply, compare the destination with the upload without writing. */
    checkOnly: Schema.optionalKey(Schema.Literal(true)),
    /** Only the source file's execute bits, for new files. */
    executeBits: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(0o111))),
    upload: Schema.NullOr(
      Schema.Struct({
        attachmentId: ChatAttachmentId.check(Schema.isPattern(/^pending-/)),
        sizeBytes: PositiveInt.check(
          Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES),
        ),
      }),
    ),
  }),
]);
export type ProjectSaveFileInput = typeof ProjectSaveFileInput.Type;

export const ProjectWriteFileResult = Schema.Struct({
  /** Upload only. A name is taken. Only a regular file offers a revision for Replace. */
  conflict: Schema.optionalKey(
    Schema.Struct({ revision: Schema.optionalKey(ProjectFileRevision) }),
  ),
  relativePath: ExactPath,
  revision: Schema.optionalKey(ProjectFileRevision),
});
export type ProjectWriteFileResult = typeof ProjectWriteFileResult.Type;

const ProjectEntryPath = ExactPath.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH));

/** One change to a file or folder of a project, by the person. It never writes over another one. */
export const ProjectChangeEntryInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  change: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("create"),
      path: ProjectEntryPath,
      entryKind: ProjectEntryKind,
    }),
    /** Renames it, or takes it to another folder, which is made if it is missing. */
    Schema.Struct({
      kind: Schema.Literal("move"),
      path: ProjectEntryPath,
      to: ProjectEntryPath,
    }),
    Schema.Struct({ kind: Schema.Literal("duplicate"), path: ProjectEntryPath }),
    /** Keeps the entry under this new UUID for some days, so that a delete without an answer can be taken back too. */
    Schema.Struct({
      kind: Schema.Literal("delete"),
      path: ProjectEntryPath,
      deletedId: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      kind: Schema.Literal("restore"),
      path: ProjectEntryPath,
      deletedId: TrimmedNonEmptyString,
    }),
  ]),
});
export type ProjectChangeEntryInput = typeof ProjectChangeEntryInput.Type;

export const ProjectChangeEntryResult = Schema.Struct({
  /** Where the entry is now. For a delete, where it was. */
  path: ExactPath,
});
export type ProjectChangeEntryResult = typeof ProjectChangeEntryResult.Type;

export const ProjectChangeEntryFailure = Schema.Literals([
  "exists",
  "gone",
  "outside",
  "git_data",
  "inside_itself",
  "failed",
]);
export type ProjectChangeEntryFailure = typeof ProjectChangeEntryFailure.Type;

/** What a person reads when an entry was not changed. */
const projectChangeEntryFailureMessage: Record<ProjectChangeEntryFailure, string> = {
  exists: "There is already something with this name. Choose another name.",
  gone: "It is not there any more. It may have been renamed, moved or deleted.",
  outside: "This place is outside the project's folder. Choose one inside it.",
  git_data: "Git keeps its own data there. Use Git to change it.",
  inside_itself: "A folder cannot go into itself. Choose another place.",
  failed:
    "Nothing was changed. Check that the disk is not full and that SSHCode is allowed to write there.",
};

export class ProjectChangeEntryError extends Schema.TaggedError<ProjectChangeEntryError>()(
  "ProjectChangeEntryError",
  {
    failure: ProjectChangeEntryFailure,
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  static because(failure: ProjectChangeEntryFailure, cause?: unknown) {
    return new ProjectChangeEntryError({
      failure,
      message: projectChangeEntryFailureMessage[failure],
      ...(cause === undefined ? {} : { cause }),
    });
  }
}

/** The environment's Scratch project, created on first request. */
export const ProjectEnsureScratchResult = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectEnsureScratchResult = typeof ProjectEnsureScratchResult.Type;

/** A project started from just a name, in a new folder the server makes. */
export const ProjectCreateNewInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  clientRequestId: ClientRequestId,
});
export type ProjectCreateNewInput = typeof ProjectCreateNewInput.Type;

export const ProjectCreateNewResult = Schema.Struct({
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  /** Why the first commit failed. The project and its files exist either way. */
  commitError: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProjectCreateNewResult = typeof ProjectCreateNewResult.Type;

export class ProjectWriteFileError extends Schema.TaggedError<ProjectWriteFileError>()(
  "ProjectWriteFileError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    relativePath: Schema.optional(TrimmedNonEmptyString),
    failure: Schema.optional(ProjectFileFailure),
    resolvedPath: Schema.optional(TrimmedNonEmptyString),
    resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
    operation: Schema.optional(ProjectFileOperation),
    operationPath: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        projectFileWriteFailureMessage(props.failure, props.operation),
    } as any);
  }
}
