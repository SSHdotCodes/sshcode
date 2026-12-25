import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import {
  ChatAttachmentId,
  IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES,
  IMAGE_ATTACHMENT_ORIGINAL_MIME_TYPES,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
} from "./chatAttachment.ts";
import { ProjectFaviconPath } from "./project.ts";
import { ToolActivityNativeAppReference } from "./providerRuntime.ts";

const ASSET_PATH_MAX_LENGTH = 4096;

export const AssetResource = Schema.Union([
  Schema.TaggedStruct("workspace-file", {
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    scriptsAllowed: Schema.optionalKey(Schema.Boolean),
  }),
  // One file served in place from anywhere the environment host can read:
  // images, videos, HTML, and PDF. An absolute path may lie outside the
  // workspace; a relative one resolves against the thread's workspace.
  Schema.TaggedStruct("media-file", {
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    // A cache-key hint only, such as the message showing the file. Each scope
    // gets its own URL, so a file rewritten at the same path loads fresh in a
    // newer message while an earlier one keeps what it first showed.
    scope: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    // Written relative to the thread's workspace, so only that host's file is
    // meant: never fall back to another environment's file at the same path.
    hostOnly: Schema.optionalKey(Schema.Literal(true)),
    // Any kind of file, handed out only as a download so nothing in it is ever shown.
    // For the owner alone, and only from servers that announce `saveFiles` in their config.
    save: Schema.optionalKey(Schema.Literal(true)),
  }),
  // A workspace file named by a draft that has no thread yet. The draft names
  // its workspace root explicitly instead of resolving one from a thread.
  Schema.TaggedStruct("draft-workspace-file", {
    cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    scriptsAllowed: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("attachment", {
    attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    /** Display name and mime from the `ChatAttachment` the caller holds. The
        server bakes both into the signed URL so downloads carry the real
        filename and Content-Type. Absent on older clients, which fall back to
        an octet-stream download without a filename. */
    fileName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
    mimeType: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
    /** Generic attachments download by default. Document viewers opt into an
        inline response after deciding the file type is safe to preview. */
    disposition: Schema.optionalKey(Schema.Literals(["inline", "attachment"])),
    /** Render an MCP App snapshot with the host theme bootstrap. */
    renderIntent: Schema.optionalKey(Schema.Literal("mcp-app")),
    /** Read the full-size sidecar instead of the copy sent to the model. */
    original: Schema.optionalKey(Schema.Boolean),
  }),
  // An image a tool returned inline, such as a device screenshot, by its order
  // in the stored output. The timeline never carries these bytes.
  // Bytes embedded in an assistant message, retrieved only after an explicit asset request.
  Schema.TaggedStruct("message-inline-image", {
    threadId: ThreadId,
    itemId: TurnItemId,
    index: NonNegativeInt,
  }),
  Schema.TaggedStruct("tool-output-image", {
    threadId: ThreadId,
    itemId: TurnItemId,
    index: NonNegativeInt,
  }),
  Schema.TaggedStruct("project-favicon", {
    cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    // A cache-key hint only. The server reads the authoritative path from the
    // project projection before it issues the signed URL.
    path: Schema.optional(ProjectFaviconPath),
  }),
  Schema.TaggedStruct("native-app-icon", {
    app: ToolActivityNativeAppReference,
  }),
  // An upload a pull request body points at on GitHub. A private repository serves these only
  // to a request that carries a credential, which the client has none of, so the server fetches
  // them with the `gh` credential the repository at `cwd` authenticates with.
  Schema.TaggedStruct("github-media", {
    cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  }),
]);
export type AssetResource = typeof AssetResource.Type;

export const AssetCreateUrlInput = Schema.Struct({
  resource: AssetResource,
});
export type AssetCreateUrlInput = typeof AssetCreateUrlInput.Type;

export const AssetImageDimensions = Schema.Struct({
  width: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
  height: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type AssetImageDimensions = typeof AssetImageDimensions.Type;

export const AssetCreateUrlResult = Schema.Struct({
  // The signed URL includes the encoded workspace root and relative path.
  relativeUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
  expiresAt: Schema.Number,
  sourcePath: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
  ),
  /** File identity and write time remain stable when only the URL is renewed. */
  fileRevision: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  /** Pixel size read from the image header, so a client can reserve the exact box before the bytes arrive. */
  imageDimensions: Schema.optional(AssetImageDimensions),
});
export type AssetCreateUrlResult = typeof AssetCreateUrlResult.Type;

export const ATTACHMENT_UPLOAD_URL_TTL_MS = 10 * 60_000;

const ImageAttachmentCreateUploadUrlInput = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("image")),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: Schema.Literals(PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES),
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES),
  ),
});

const fileAttachmentCreateUploadUrlInput = (maxBytes: number) =>
  Schema.Struct({
    type: Schema.Literal("file"),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    sizeBytes: NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(maxBytes),
    ),
  });

const OriginalAttachmentCreateUploadUrlInput = Schema.Struct({
  type: Schema.Literal("original"),
  attachmentId: ChatAttachmentId.check(Schema.isPattern(/^pending-/)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: Schema.Literals(IMAGE_ATTACHMENT_ORIGINAL_MIME_TYPES),
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES),
  ),
});

/** What an agent can upload: originals and files past the usual cap come only from the app. */
export const SentAttachmentCreateUploadUrlInput = Schema.Union([
  ImageAttachmentCreateUploadUrlInput,
  fileAttachmentCreateUploadUrlInput(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
]);
/** The upload route refuses a file past the usual cap on a connection that cannot carry it. */
export const AttachmentCreateUploadUrlInput = Schema.Union([
  ImageAttachmentCreateUploadUrlInput,
  fileAttachmentCreateUploadUrlInput(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES),
  OriginalAttachmentCreateUploadUrlInput,
]);
export type AttachmentCreateUploadUrlInput = typeof AttachmentCreateUploadUrlInput.Type;

export const AttachmentCreateUploadUrlResult = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  relativeUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  expiresAt: Schema.Number,
});
export type AttachmentCreateUploadUrlResult = typeof AttachmentCreateUploadUrlResult.Type;

/**
 * Answers a GET on an upload URL: the bytes kept so far. A client whose upload broke off sends the
 * rest with `?offset=`. Older servers answer 404, and the client starts from the first byte.
 */
export const AttachmentUploadStatus = Schema.Struct({ receivedBytes: NonNegativeInt });
export type AttachmentUploadStatus = typeof AttachmentUploadStatus.Type;

export const AttachmentDeleteInput = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type AttachmentDeleteInput = typeof AttachmentDeleteInput.Type;

export class AttachmentUploadSigningKeyError extends Schema.TaggedError<AttachmentUploadSigningKeyError>()(
  "AttachmentUploadSigningKeyError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "This computer could not get ready for the upload. Try again.";
  }
}

export class AssetWorkspaceContextNotFoundError extends Schema.TaggedError<AssetWorkspaceContextNotFoundError>()(
  "AssetWorkspaceContextNotFoundError",
  {
    resource: AssetResource,
  },
) {
  override get message(): string {
    return "The chat or project this file belongs to is gone.";
  }
}

export class AssetWorkspaceContextResolutionError extends Schema.TaggedError<AssetWorkspaceContextResolutionError>()(
  "AssetWorkspaceContextResolutionError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The project of this file could not be read. Try again.";
  }
}

export class AssetWorkspaceRootNormalizationError extends Schema.TaggedError<AssetWorkspaceRootNormalizationError>()(
  "AssetWorkspaceRootNormalizationError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The project's folder could not be opened. It may have been moved or deleted.";
  }
}

export class AssetWorkspacePathValidationError extends Schema.TaggedError<AssetWorkspacePathValidationError>()(
  "AssetWorkspacePathValidationError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "This file is outside the project's folder.";
  }
}

export class AssetPreviewTypeValidationError extends Schema.TaggedError<AssetPreviewTypeValidationError>()(
  "AssetPreviewTypeValidationError",
  {
    resource: AssetResource,
  },
) {
  override get message(): string {
    // Draft resources serve absolute paths through the same host-media
    // validation as media files, so they share its message.
    return this.resource._tag === "media-file" || this.resource._tag === "draft-workspace-file"
      ? "Only images, videos, audio, HTML and PDF files can be shown here."
      : "Only web pages, PDF files and images can be shown here.";
  }
}

export class AssetWorkspaceAssetInspectionError extends Schema.TaggedError<AssetWorkspaceAssetInspectionError>()(
  "AssetWorkspaceAssetInspectionError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The file could not be read. Try again.";
  }
}

export class AssetWorkspaceAssetNotFoundError extends Schema.TaggedError<AssetWorkspaceAssetNotFoundError>()(
  "AssetWorkspaceAssetNotFoundError",
  {
    resource: AssetResource,
  },
) {
  override get message(): string {
    return this.resource._tag === "tool-output-image"
      ? "The picture is no longer there."
      : FILE_SAVE_FAILURE_MESSAGES.missing;
  }
}

export class AssetWorkspaceResolutionError extends Schema.TaggedError<AssetWorkspaceResolutionError>()(
  "AssetWorkspaceResolutionError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The project's folder could not be opened. Try again.";
  }
}

export class AssetAttachmentNotFoundError extends Schema.TaggedError<AssetAttachmentNotFoundError>()(
  "AssetAttachmentNotFoundError",
  {
    resource: AssetResource,
  },
) {
  override get message(): string {
    return "The attachment is no longer there.";
  }
}

export class AssetProjectFaviconResolutionError extends Schema.TaggedError<AssetProjectFaviconResolutionError>()(
  "AssetProjectFaviconResolutionError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The project's icon could not be found. Try again.";
  }
}

export class AssetProjectFaviconInspectionError extends Schema.TaggedError<AssetProjectFaviconInspectionError>()(
  "AssetProjectFaviconInspectionError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The project's icon could not be read. Try again.";
  }
}

export class AssetProjectFaviconNotFoundError extends Schema.TaggedError<AssetProjectFaviconNotFoundError>()(
  "AssetProjectFaviconNotFoundError",
  {
    resource: AssetResource,
  },
) {
  override get message(): string {
    return "The project's icon is no longer there.";
  }
}

export class AssetSigningKeyLoadError extends Schema.TaggedError<AssetSigningKeyLoadError>()(
  "AssetSigningKeyLoadError",
  {
    resource: AssetResource,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "This computer could not hand over the file. Try again.";
  }
}

export class AssetGitHubMediaUrlValidationError extends Schema.TaggedError<AssetGitHubMediaUrlValidationError>()(
  "AssetGitHubMediaUrlValidationError",
  {},
) {
  override get message(): string {
    return "Only pictures and files on GitHub can be loaded with your GitHub sign-in.";
  }
}

/** Why a linked file could not be saved. */
export const FileSaveFailure = Schema.Literals([
  "missing",
  "changed",
  "no_permission",
  "not_a_file",
  "not_owner",
  "unreadable",
]);
export type FileSaveFailure = typeof FileSaveFailure.Type;

/** The words for it, the same on every device. */
export const FILE_SAVE_FAILURE_MESSAGES: Record<FileSaveFailure, string> = {
  missing: "The file is no longer there.",
  changed: "The file changed while it was being saved. Try again.",
  no_permission: "SSHCode is not allowed to read this file on its computer.",
  not_a_file: "This is a folder or a special file, so there is nothing to save.",
  not_owner: "Only the owner of this computer can save files from it.",
  unreadable: "The file could not be read. Try again.",
};

/** How the download itself answers for each reason. */
export const FILE_SAVE_STATUS: Record<FileSaveFailure, number> = {
  missing: 404,
  changed: 409,
  no_permission: 403,
  not_a_file: 422,
  not_owner: 403,
  unreadable: 500,
};

export class AssetFileSaveError extends Schema.TaggedError<AssetFileSaveError>()(
  "AssetFileSaveError",
  {
    reason: FileSaveFailure,
  },
) {
  override get message(): string {
    return FILE_SAVE_FAILURE_MESSAGES[this.reason];
  }
}

export const AssetAccessError = Schema.Union([
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  AssetWorkspaceRootNormalizationError,
  AssetWorkspacePathValidationError,
  AssetPreviewTypeValidationError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceResolutionError,
  AssetAttachmentNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetGitHubMediaUrlValidationError,
  AssetSigningKeyLoadError,
  AssetFileSaveError,
]);
export type AssetAccessError = typeof AssetAccessError.Type;

export const ASSET_URL_BATCH_MAX = 64;

/** Several `AssetCreateUrlInput` resources in one call, for a screen full of pictures. */
export const AssetCreateUrlsInput = Schema.Struct({
  resources: Schema.Array(AssetResource).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(ASSET_URL_BATCH_MAX),
  ),
});
export type AssetCreateUrlsInput = typeof AssetCreateUrlsInput.Type;

/** One answer per resource, in the order asked. One missing file does not fail the others. */
export const AssetCreateUrlsResult = Schema.Struct({
  answers: Schema.Array(
    Schema.Union([
      Schema.TaggedStruct("url", { url: AssetCreateUrlResult }),
      Schema.TaggedStruct("error", {
        error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
      }),
    ]),
  ),
});
export type AssetCreateUrlsResult = typeof AssetCreateUrlsResult.Type;
