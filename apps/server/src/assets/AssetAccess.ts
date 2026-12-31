import {
  openingImageResources,
  openingImageRows,
  threadMediaIndex,
  threadMediaOccurrenceId,
} from "@t3tools/client-runtime/thread-media";
import type { AssetResource, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import {
  AssetAttachmentNotFoundError,
  AssetFileSaveError,
  AssetGitHubMediaUrlValidationError,
  AssetPreviewTypeValidationError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetSigningKeyLoadError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspacePathValidationError,
  AssetWorkspaceResolutionError,
  AssetWorkspaceRootNormalizationError,
  AuthSessionId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  ToolActivityNativeAppReference,
  TurnItemId,
} from "@t3tools/contracts";
import {
  audioMimeTypeFromExtension,
  hostPreviewMimeTypeFromExtension,
  isWorkspaceImagePreviewPath,
  isWorkspacePreviewEntryPath,
  mediaMimeTypeFromExtension,
  WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
  WORKSPACE_IMAGE_PREVIEW_EXTENSIONS,
} from "@t3tools/shared/filePreview";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
  type ImageDimensions,
} from "@t3tools/shared/imageDimensions";
import { base64BodyEnd } from "@t3tools/shared/base64Body";
import { githubMediaFetchUrl, githubMediaFileName } from "@t3tools/shared/githubMedia";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import {
  isProjectFaviconPath,
  PROJECT_FAVICON_FALLBACK_MARKER,
} from "@t3tools/shared/projectFavicon";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  signPayload,
  timingSafeEqualBase64Url,
} from "../auth/utils.ts";
import * as E2eRequestSession from "../auth/E2eRequestSession.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { isTrustedOwnerKey } from "../auth/TrustedOwnerKeys.ts";
import {
  parseAttachmentFileExtension,
  resolveAttachmentOriginalPathById,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  FILE_SAVE_TICKET_TTL_MS,
  FILE_SAVE_URL_NAME,
  inspectFileToSave,
  openFileToSave,
  type FileToSave,
} from "./FileSave.ts";
import * as NativeAppIconResolver from "./NativeAppIconResolver.ts";
import { extractIcnsPng } from "./icns.ts";
import {
  findUniqueNestedImage,
  lstatFilePath,
  openMediaFile,
  realPathWithoutNativeResolver,
  readMediaFileHeader,
  statFilePath,
  type OpenMediaFile,
} from "./MediaFile.ts";
import { viewedImageCopyPath } from "./viewedImageCopies.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

export const ASSET_ROUTE_PREFIX = "/api/assets";

const SIGNING_SECRET_NAME = "asset-access-signing-key";
const ASSET_TOKEN_TTL_MS = 60 * 60 * 1000;
const PROJECT_FAVICON_TOKEN_BUCKET_MS = 30 * 60 * 1000;
const HTML_ATTACHMENT_TOKEN_BUCKET_MS = 30 * 60 * 1000;
const PROJECT_FAVICON_VERSION_PREFIX = "v";
// Clients draw project icons from a 96px thumbnail at most.
const PROJECT_FAVICON_ICNS_MIN_SIZE = 96;
const INLINE_VIDEO_MIME_TYPE_PATTERN = /^video\/[\w!#$&^.+-]+$/i;
// Extensions a document viewer, image or audio player may request inline. The extension comes from
// the attachment id the server assigned, never from the client's mime type.
const INLINE_PREVIEW_MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  html: "text/html",
  htm: "text/html",
  svg: "image/svg+xml",
};
const inlinePreviewMimeTypeForExtension = (extension: string) =>
  INLINE_PREVIEW_MIME_TYPES[extension] ?? audioMimeTypeFromExtension(`.${extension}`) ?? undefined;
const PREVIEW_ASSET_EXTENSIONS = new Set([
  ...WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
  ...WORKSPACE_IMAGE_PREVIEW_EXTENSIONS,
  ".css",
  ".js",
  ".mjs",
  ".otf",
  ".ttf",
  ".woff",
  ".woff2",
]);

const AssetClaimsSchema = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("workspace-file"),
    workspaceRoot: Schema.String,
    baseRelativePath: Schema.String,
    entryFileName: Schema.optionalKey(Schema.String),
    scriptsAllowedFile: Schema.optionalKey(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("workspace-file-exact"),
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("media-file-exact"),
    filePath: Schema.String,
    /** What the link to a picture without an ending says it is, see `pictureLinkType`. */
    pictureType: Schema.optionalKey(Schema.String),
    device: Schema.String,
    inode: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("file-save"),
    ticketId: Schema.String,
    filePath: Schema.String,
    fileName: Schema.String,
    device: Schema.String,
    inode: Schema.String,
    fileRevision: Schema.optionalKey(Schema.String),
    sessionId: Schema.optionalKey(Schema.String),
    trustedOwnerKey: Schema.optionalKey(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("attachment"),
    attachmentId: Schema.String,
    /** Decided at mint time. Absent tokens (from before this field) serve
        inline, which is only ever the image case. */
    download: Schema.optionalKey(Schema.Boolean),
    /** Display name and mime the caller supplied at mint time; drive the
        download filename and Content-Type. */
    fileName: Schema.optionalKey(Schema.String),
    mimeType: Schema.optionalKey(Schema.String),
    renderIntent: Schema.optionalKey(Schema.Literal("mcp-app")),
    original: Schema.optionalKey(Schema.Boolean),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("project-favicon"),
    workspaceRoot: Schema.String,
    relativePath: Schema.NullOr(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("project-favicon-external"),
    filePath: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("native-app-icon"),
    app: ToolActivityNativeAppReference,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("message-inline-image"),
    threadId: ThreadId,
    itemId: TurnItemId,
    index: Schema.Number,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("tool-output-image"),
    threadId: ThreadId,
    itemId: TurnItemId,
    index: Schema.Number,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("github-media"),
    /** Already narrowed to a GitHub media host at mint time; the signature is what keeps it there. */
    url: Schema.String,
    cwd: Schema.String,
    expiresAt: Schema.Number,
  }),
]);
type AssetClaims = typeof AssetClaimsSchema.Type;

const AssetClaimsJson = Schema.fromJsonString(AssetClaimsSchema);
const decodeAssetClaims = Schema.decodeUnknownOption(AssetClaimsJson);
const encodeAssetClaims = Schema.encodeSync(AssetClaimsJson);

const MAX_PENDING_FILE_SAVE_TICKETS = 4096;
const pendingFileSaveTickets = new Map<string, number>();

const registerFileSaveTicket = (ticketId: string, expiresAt: number, now: number) => {
  for (const [id, expiry] of pendingFileSaveTickets) {
    if (expiry <= now) pendingFileSaveTickets.delete(id);
  }
  while (pendingFileSaveTickets.size >= MAX_PENDING_FILE_SAVE_TICKETS) {
    const oldest = pendingFileSaveTickets.keys().next();
    if (oldest.done) break;
    pendingFileSaveTickets.delete(oldest.value);
  }
  pendingFileSaveTickets.set(ticketId, expiresAt);
};

const consumeFileSaveTicket = (ticketId: string, now: number): boolean => {
  const expiresAt = pendingFileSaveTickets.get(ticketId);
  if (expiresAt === undefined) return false;
  pendingFileSaveTickets.delete(ticketId);
  return expiresAt > now;
};

export type ResolvedAsset =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly download?: boolean;
      readonly fileName?: string;
      readonly mimeType?: string;
      readonly file?: OpenMediaFile;
      readonly renderIntent?: "mcp-app";
      readonly workspaceHtmlScriptsAllowed?: boolean;
    }
  | FileToSave
  | {
      readonly kind: "bytes";
      readonly bytes: Uint8Array;
      readonly mimeType: string;
    }
  | {
      readonly kind: "github-media";
      readonly url: string;
      readonly cwd: string;
      /** When the signed URL that granted this stops working, which bounds how long a client
          may keep the bytes it fetched with it. */
      readonly expiresAt: number;
    };

function decodeClaims(encodedPayload: string): AssetClaims | null {
  try {
    return Option.getOrNull(decodeAssetClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

function decodeRelativePath(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

const optionOnNotFound = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  effect.pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
    }),
  );

/** Reads a stored MCP HTML snapshot; null means it exceeds the preview limit. */
export const readMcpAppHtml = Effect.fn("AssetAccess.readMcpAppHtml")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  // Stored snapshots also contain a bounded CSP meta tag (up to 32 domains
  // per directive). Bound the read even if the attachment grows after minting.
  const limit = MCP_APP_MAX_HTML_BYTES + 128 * 1024;
  const chunks = yield* Stream.runCollect(fileSystem.stream(filePath, { bytesToRead: limit + 1 }));
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  if (size > limit) return null;
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.byteLength;
  }
  return bytes;
});

/**
 * Decodes one image a tool returned inline; null when the stored item has no
 * such image, or it is larger than a provider turn accepts.
 */
const readToolOutputImage = Effect.fn("AssetAccess.readToolOutputImage")(function* (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly index: number;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const item = yield* orchestrator.getTurnItem(input);
  const image =
    item?.type === "dynamic_tool" ? toolOutputImages(item.output)[input.index] : undefined;
  return image?.data === undefined || image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
    ? null
    : { mimeType: image.mimeType, bytes: Buffer.from(image.data, "base64") };
});

/** Reads one embedded message image only after its asset is requested. */
const readMessageInlineImage = Effect.fn("AssetAccess.readMessageInlineImage")(function* (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly index: number;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const item = yield* orchestrator.getTurnItem(input);
  if (!item || item.type !== "assistant_message") return null;
  const media = threadMediaIndex(
    {
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: input.threadId,
          sourceItemId: input.itemId,
          item,
        },
      ],
      messages: [],
    },
    { workspaceRoot: "." },
  ).find(
    (candidate) =>
      candidate.id ===
      threadMediaOccurrenceId(input.threadId, input.itemId, "markdown", input.index),
  );
  if (!media || media.target.type !== "url") return null;
  const { url } = media.target;
  const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(url);
  if (
    !match ||
    !isProviderSendTurnSupportedImageMimeType(match[1]!) ||
    url.length - match[0].length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH ||
    base64BodyEnd(url, match[0].length) !== url.length
  )
    return null;
  const bytes = Buffer.from(url.slice(match[0].length), "base64");
  if (!bytes.length || bytes.length > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return null;
  return { mimeType: match[1]!.toLowerCase(), bytes };
});

/** Serves an `.icns` favicon as its embedded PNG, since browsers cannot draw it. */
const projectFaviconAsset = Effect.fn("AssetAccess.projectFaviconAsset")(function* (
  filePath: string,
) {
  if (!filePath.toLowerCase().endsWith(".icns")) {
    return { kind: "file", path: filePath } satisfies ResolvedAsset;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const bytes = yield* WorkspacePaths.projectFileProbe(fileSystem.readFile(filePath)).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to read project icon image.", { filePath, cause }),
    ),
    Effect.orElseSucceed(() => null),
  );
  const png = bytes ? extractIcnsPng(bytes, PROJECT_FAVICON_ICNS_MIN_SIZE) : null;
  return png
    ? ({ kind: "bytes", bytes: png, mimeType: "image/png" } satisfies ResolvedAsset)
    : null;
});

const resolveCanonicalFile = Effect.fn("AssetAccess.resolveCanonicalFile")(function* (
  filePath: string,
  relativeImage?: { readonly workspaceRoot: string; readonly relativePath: string },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (requested: string) =>
    optionOnNotFound(fileSystem.realPath(requested)).pipe(
      Effect.flatMap((native) =>
        Option.isSome(native)
          ? Effect.succeed(native)
          : realPathWithoutNativeResolver(requested).pipe(Effect.map(Option.fromNullishOr)),
      ),
    );
  const canonicalRoot = relativeImage
    ? yield* realPath(relativeImage.workspaceRoot)
    : Option.none<string>();
  if (relativeImage && Option.isNone(canonicalRoot)) return null;

  let canonicalFile = yield* realPath(filePath);
  if (relativeImage && Option.isSome(canonicalRoot)) {
    if (Option.isNone(canonicalFile)) {
      const nested = yield* Effect.tryPromise((signal) =>
        findUniqueNestedImage(canonicalRoot.value, relativeImage.relativePath, signal),
      );
      if (nested === null) return null;
      canonicalFile = yield* realPath(nested);
    }
    if (Option.isSome(canonicalFile)) {
      const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
      const path = yield* Path.Path;
      yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: canonicalRoot.value,
        relativePath: path.relative(canonicalRoot.value, canonicalFile.value),
      });
    }
  }
  if (Option.isNone(canonicalFile)) return null;
  const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile.value));
  return Option.isSome(info) && info.value.type === "File" ? canonicalFile.value : null;
});

const resolveCanonicalWorkspaceFile = Effect.fn("AssetAccess.resolveCanonicalWorkspaceFile")(
  function* (input: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly previewFolder?: string;
    readonly isEntry?: boolean;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const resolved = yield* workspacePaths.resolveRelativePathWithinRoot(input).pipe(
      Effect.asSome,
      Effect.catchTags({
        WorkspacePathOutsideRootError: () => Effect.succeedNone,
      }),
    );
    if (Option.isNone(resolved)) return null;

    const [canonicalRoot, canonicalFile] = yield* Effect.all([
      optionOnNotFound(fileSystem.realPath(input.workspaceRoot)),
      optionOnNotFound(fileSystem.realPath(resolved.value.absolutePath)),
    ]);
    if (Option.isNone(canonicalRoot) || Option.isNone(canonicalFile)) return null;

    const path = yield* Path.Path;
    const relative = path.relative(canonicalRoot.value, canonicalFile.value);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return null;

    if (input.previewFolder !== undefined) {
      const folder = yield* optionOnNotFound(
        fileSystem.realPath(path.join(canonicalRoot.value, input.previewFolder)),
      );
      if (Option.isNone(folder)) return null;
      const fromFolder = path.relative(folder.value, canonicalFile.value);
      const outside =
        fromFolder === ".." ||
        fromFolder.startsWith(`..${path.sep}`) ||
        path.isAbsolute(fromFolder);
      if (outside && !input.isEntry) return null;
      if (
        (outside ? relative : fromFolder).split(path.sep).some((segment) => segment.startsWith("."))
      )
        return null;
    }
    const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile.value));
    return Option.isSome(info) && info.value.type === "File" ? canonicalFile.value : null;
  },
);

const resolveCanonicalWorkspaceFileForRequest = (
  input: Parameters<typeof resolveCanonicalWorkspaceFile>[0],
) =>
  resolveCanonicalWorkspaceFile(input).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to resolve canonical asset path.", {
        workspaceRoot: input.workspaceRoot,
        relativePath: input.relativePath,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );

/**
 * Reads pixel dimensions from an image's header so clients can reserve the
 * exact box before the bytes arrive. Best effort: an unreadable or unsupported
 * file just leaves the field out, and the client measures after decode. Only
 * formats the parser understands have their headers read.
 */
const HEADER_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".jfif", ".gif", ".webp"]);

/** From the identity-checked, non-blocking handle the caller already holds. */
const readImageDimensionsFromOpenFile = (filePath: string, file: OpenMediaFile) =>
  readMediaFileHeader(filePath, file, IMAGE_DIMENSIONS_HEADER_BYTES).pipe(
    Effect.map(readImageDimensions),
    Effect.orElseSucceed((): ImageDimensions | null => null),
  );

const mediaRevisionFromStats = (info: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

const mediaRevision = ({ info }: OpenMediaFile) => mediaRevisionFromStats(info);

// Require at least 1s since mtime before trusting stat-based cache hits so equal-length overwrites
// within the same filesystem timestamp tick still re-read headers/content.
const RACY_CLEAN_WINDOW_MS = 1_000;
const isRacyCleanStats = (info: { readonly mtimeMs: bigint }, nowMs: number) =>
  nowMs - Number(info.mtimeMs) >= RACY_CLEAN_WINDOW_MS;

const IMAGE_METADATA_CACHE_MAX = 2_048;
const ATTACHMENT_PATH_CACHE_MAX = 2_048;
const FAVICON_REVISION_CACHE_MAX = 512;

interface CachedImageMetadata {
  readonly fileRevision: string;
  readonly device: string;
  readonly inode: string;
  readonly dimensions: ImageDimensions | null;
  readonly hasDimensions: boolean;
}

const imageMetadataCache = new Map<string, CachedImageMetadata>();
const attachmentPathCache = new Map<string, string>();
const faviconRevisionCache = new Map<
  string,
  { readonly fileRevision: string; readonly revision: string }
>();

const lruGet = <V>(cache: Map<string, V>, key: string): V | undefined => {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
};

const lruSet = <V>(cache: Map<string, V>, key: string, value: V, maxSize: number): void => {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
};

interface OpenPage {
  readonly revision: string;
  /** What the page loaded from its folder, with the state it had then; null when it was missing. */
  readonly files: Map<string, string | null>;
}
const OPEN_PAGES_MAX = 128;
/** A page that loads more is loaded again after every command, as one we know nothing of. */
const OPEN_PAGE_FILES_MAX = 1_000;
const openPages = new Map<string, OpenPage>();
let lastPageRevision = 0;

interface PageClaims {
  readonly workspaceRoot: string;
  readonly baseRelativePath: string;
  readonly entryFileName?: string | undefined;
}
const openPageKey = (page: PageClaims) =>
  JSON.stringify([page.workspaceRoot, page.baseRelativePath, page.entryFileName]);

const pageFileState = (filePath: string) =>
  lstatFilePath(filePath).pipe(
    Effect.map(mediaRevisionFromStats),
    Effect.orElseSucceed(() => null),
  );

const notePageFile = Effect.fnUntraced(function* (page: PageClaims, filePath: string) {
  const files = lruGet(openPages, openPageKey(page))?.files;
  // The first state stays: a file asked for again after a change means an outdated page.
  if (files === undefined || files.has(filePath) || files.size > OPEN_PAGE_FILES_MAX) return;
  const state = yield* pageFileState(filePath);
  if (!files.has(filePath)) files.set(filePath, state);
});

/**
 * The revision of an HTML page: another one once the page or anything it loaded from its folder
 * changed. So a page somebody reads or fills in is not loaded again after every command.
 */
const pageRevision = Effect.fnUntraced(function* (page: PageClaims, entryPath: string) {
  const key = openPageKey(page);
  const open = lruGet(openPages, key);
  if (open !== undefined && open.files.size <= OPEN_PAGE_FILES_MAX) {
    const same = yield* Effect.forEach(
      open.files,
      ([filePath, state]) => Effect.map(pageFileState(filePath), (current) => current === state),
      { concurrency: 8 },
    );
    if (same.every(Boolean)) return open.revision;
  }
  lastPageRevision = Math.max(lastPageRevision + 1, yield* Clock.currentTimeMillis);
  const revision = `page:${lastPageRevision}`;
  const files = new Map([[entryPath, yield* pageFileState(entryPath)]]);
  lruSet(openPages, key, { revision, files }, OPEN_PAGES_MAX);
  return revision;
});

// An image needs a fresh revision even when we cannot read its dimensions.
// Use the same non-blocking handle for both so a FIFO swap cannot hang the request.
const inspectImage = (
  filePath: string,
  readDimensions: boolean,
  knownLstat?: {
    readonly isFile: () => boolean;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly mtimeMs: bigint;
  } | null,
) =>
  Effect.gen(function* () {
    const cached = lruGet(imageMetadataCache, filePath);
    if (cached !== undefined && (!readDimensions || cached.hasDimensions)) {
      const nowMs = yield* Clock.currentTimeMillis;
      const info =
        knownLstat !== undefined
          ? knownLstat
          : yield* lstatFilePath(filePath).pipe(Effect.orElseSucceed(() => null));
      if (
        info !== null &&
        info.isFile() &&
        info.ino !== 0n &&
        mediaRevisionFromStats(info) === cached.fileRevision &&
        isRacyCleanStats(info, nowMs)
      ) {
        return {
          dimensions: readDimensions ? cached.dimensions : null,
          fileRevision: cached.fileRevision,
        };
      }
      imageMetadataCache.delete(filePath);
    }
    return yield* openMediaFile(filePath).pipe(
      Effect.flatMap((file) =>
        file === null
          ? Effect.succeed(null)
          : Effect.map(
              readDimensions
                ? readImageDimensionsFromOpenFile(filePath, file)
                : Effect.succeed(null),
              (dimensions) => {
                const fileRevision = mediaRevision(file);
                lruSet(
                  imageMetadataCache,
                  filePath,
                  {
                    fileRevision,
                    device: file.info.dev.toString(),
                    inode: file.info.ino.toString(),
                    dimensions,
                    hasDimensions: readDimensions,
                  },
                  IMAGE_METADATA_CACHE_MAX,
                );
                return { dimensions, fileRevision };
              },
            ),
      ),
      Effect.scoped,
      Effect.orElseSucceed(() => null),
    );
  });

/**
 * The URL is a separate request. Send just enough to size the last pictures before that
 * round trip. Only inspect exact files in the project, never search for a missing one.
 */
export const openingImageSizes = Effect.fn("AssetAccess.openingImageSizes")(
  function* (projection: OrchestrationV2ThreadProjection) {
    const visibleTurnItems = openingImageRows(projection);
    if (!visibleTurnItems.length) return [];
    const { thread, messages } = projection;
    const workspaceRoot =
      thread.worktreePath ??
      Option.getOrUndefined(yield* (yield* ProjectStore.ProjectStoreV2).getShell(thread.projectId))
        ?.workspaceRoot;
    if (!workspaceRoot) return [];
    const path = yield* Path.Path;
    // A reply the Markdown parser cannot handle must still reach the client.
    const resources = yield* Effect.try(() =>
      openingImageResources({ visibleTurnItems, messages }, thread.id, workspaceRoot),
    );
    const images = yield* Effect.forEach(
      resources,
      Effect.fnUntraced(function* (resource) {
        if (
          !path.isAbsolute(resource.path) ||
          resource.path.length > 4096 ||
          !HEADER_IMAGE_EXTENSIONS.has(path.extname(resource.path).toLowerCase())
        )
          return null;
        const file = yield* resolveCanonicalWorkspaceFile({
          workspaceRoot,
          relativePath: path.relative(workspaceRoot, resource.path),
        }).pipe(Effect.orElseSucceed(() => null));
        if (!file || !HEADER_IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())) return null;
        const image = yield* inspectImage(file, true);
        return image?.dimensions
          ? { messageId: resource.scope, path: resource.path, ...image.dimensions }
          : null;
      }),
      { concurrency: 4 },
    );
    return images.filter((image) => image !== null);
  },
  (effect) =>
    effect.pipe(
      Effect.timeout(30),
      Effect.orElseSucceed(() => []),
    ),
);

/**
 * A download cache, as Hugging Face's, keeps `photo.png` as a link to a file named by its checksum.
 * Such a file is served as the picture its link names, when its own bytes are a picture's.
 */
const pictureLinkType = (linkExtension: string, targetExtension: string) =>
  targetExtension === "" && HEADER_IMAGE_EXTENSIONS.has(linkExtension.toLowerCase())
    ? mediaMimeTypeFromExtension(linkExtension)
    : null;

const finalizeAbsoluteMediaFileAsset = Effect.fn("AssetAccess.finalizeAbsoluteMediaFileAsset")(
  function* (input: {
    readonly requestedPath: string;
    readonly resource: AssetResource;
    readonly expiresAt: number;
    readonly relativeImage?: { readonly workspaceRoot: string; readonly relativePath: string };
  }) {
    const path = yield* Path.Path;
    const canonicalFile = yield* resolveCanonicalFile(
      input.requestedPath,
      input.relativeImage,
    ).pipe(
      Effect.mapError((cause) =>
        cause._tag === "WorkspacePathOutsideRootError"
          ? new AssetWorkspacePathValidationError({ resource: input.resource, cause })
          : new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
      ),
    );
    if (!canonicalFile) {
      return yield* new AssetWorkspaceAssetNotFoundError({ resource: input.resource });
    }
    const extension = path.extname(canonicalFile);
    const pictureType = pictureLinkType(path.extname(input.requestedPath), extension);
    if (pictureType === null && hostPreviewMimeTypeFromExtension(extension) === null) {
      return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
    }
    const wantsDimensions =
      pictureType !== null || HEADER_IMAGE_EXTENSIONS.has(extension.toLowerCase());
    let opened: {
      readonly fileRevision: string;
      readonly identity: { readonly device: string; readonly inode: string };
      readonly dimensions: ImageDimensions | null;
    } | null = null;
    const cachedMeta = lruGet(imageMetadataCache, canonicalFile);
    if (cachedMeta !== undefined && (!wantsDimensions || cachedMeta.hasDimensions)) {
      const nowMs = yield* Clock.currentTimeMillis;
      const info = yield* lstatFilePath(canonicalFile).pipe(Effect.orElseSucceed(() => null));
      if (
        info !== null &&
        info.isFile() &&
        info.ino !== 0n &&
        mediaRevisionFromStats(info) === cachedMeta.fileRevision &&
        isRacyCleanStats(info, nowMs)
      ) {
        opened = {
          fileRevision: cachedMeta.fileRevision,
          identity: { device: cachedMeta.device, inode: cachedMeta.inode },
          dimensions: wantsDimensions ? cachedMeta.dimensions : null,
        };
      } else {
        imageMetadataCache.delete(canonicalFile);
      }
    }
    if (opened === null) {
      opened = yield* openMediaFile(canonicalFile).pipe(
        Effect.flatMap((file) =>
          file === null
            ? Effect.succeed(null)
            : Effect.map(
                wantsDimensions
                  ? readImageDimensionsFromOpenFile(canonicalFile, file)
                  : Effect.succeed(null),
                (dimensions) => {
                  const fileRevision = mediaRevision(file);
                  const identity = {
                    device: file.info.dev.toString(),
                    inode: file.info.ino.toString(),
                  };
                  lruSet(
                    imageMetadataCache,
                    canonicalFile,
                    {
                      fileRevision,
                      device: identity.device,
                      inode: identity.inode,
                      dimensions,
                      hasDimensions: wantsDimensions,
                    },
                    IMAGE_METADATA_CACHE_MAX,
                  );
                  return { fileRevision, identity, dimensions };
                },
              ),
        ),
        Effect.scoped,
        Effect.mapError(
          (cause) => new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
        ),
      );
    }
    if (!opened) {
      return yield* new AssetWorkspaceAssetNotFoundError({ resource: input.resource });
    }
    if (pictureType !== null && opened.dimensions === null) {
      return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
    }
    return {
      claims: {
        version: 1 as const,
        kind: "media-file-exact" as const,
        filePath: canonicalFile,
        ...(pictureType !== null ? { pictureType } : {}),
        ...opened.identity,
        expiresAt: input.expiresAt,
      },
      fileName: path.basename(canonicalFile),
      fileRevision: opened.fileRevision,
      imageDimensions: opened.dimensions,
    };
  },
);

const finalizeWorkspaceFileAsset = Effect.fn("AssetAccess.finalizeWorkspaceFileAsset")(
  function* (input: {
    readonly workspaceRoot: string;
    readonly requestedPath: string;
    readonly resource: AssetResource;
    readonly expiresAt: number;
  }) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const relativePath = path.isAbsolute(input.requestedPath)
      ? path.relative(input.workspaceRoot, input.requestedPath)
      : input.requestedPath;
    const resolved = yield* workspacePaths
      .resolveRelativePathWithinRoot({ workspaceRoot: input.workspaceRoot, relativePath })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspacePathValidationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
    if (!isWorkspacePreviewEntryPath(resolved.relativePath)) {
      return yield* new AssetPreviewTypeValidationError({
        resource: input.resource,
      });
    }
    const canonicalFile = yield* resolveCanonicalWorkspaceFile({
      workspaceRoot: input.workspaceRoot,
      relativePath: resolved.relativePath,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceAssetInspectionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    if (!canonicalFile) {
      return yield* new AssetWorkspaceAssetNotFoundError({
        resource: input.resource,
      });
    }
    if (!isWorkspacePreviewEntryPath(canonicalFile)) {
      return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
    }
    const canonicalWorkspaceRoot = yield* fileSystem.realPath(input.workspaceRoot).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceResolutionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    const isImage = isWorkspaceImagePreviewPath(resolved.relativePath);
    const image = isImage
      ? yield* inspectImage(
          canonicalFile,
          HEADER_IMAGE_EXTENSIONS.has(path.extname(resolved.relativePath).toLowerCase()),
        )
      : null;
    const page = {
      workspaceRoot: canonicalWorkspaceRoot,
      baseRelativePath: path.dirname(resolved.relativePath),
      entryFileName: path.basename(resolved.relativePath),
    };
    return {
      claims: isImage
        ? {
            version: 1 as const,
            kind: "workspace-file-exact" as const,
            workspaceRoot: canonicalWorkspaceRoot,
            relativePath: resolved.relativePath,
            expiresAt: input.expiresAt,
          }
        : {
            version: 1 as const,
            kind: "workspace-file" as const,
            ...page,
            ...((input.resource._tag === "workspace-file" ||
              input.resource._tag === "draft-workspace-file") &&
            input.resource.scriptsAllowed === true &&
            /\.html?$/i.test(resolved.relativePath)
              ? { scriptsAllowedFile: path.basename(resolved.relativePath) }
              : {}),
            expiresAt: input.expiresAt,
          },
      fileName: path.basename(resolved.relativePath),
      imageDimensions: image?.dimensions ?? null,
      fileRevision: isImage ? image?.fileRevision : yield* pageRevision(page, canonicalFile),
    };
  },
);

export const issueAssetUrl = Effect.fn("AssetAccess.issueAssetUrl")(function* (input: {
  readonly resource: AssetResource;
  readonly workspaceRoot?: string;
  readonly projectFaviconPath?: string;
  /** The project's clone has not landed, so its icon is reported missing without a lookup. */
  readonly projectCheckoutPending?: boolean;
  /** The caller checked that the owner asks. Without it no `save` ticket is made. */
  readonly ownerSaves?: boolean;
  /** The owner's authenticated session, bound into `file-save` tickets so no other device or revoked session can use them. */
  readonly ownerSession?: Pick<
    EnvironmentAuth.AuthenticatedSession,
    "sessionId" | "subject" | "proofKeyThumbprint"
  >;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  let expiresAt = (yield* Clock.currentTimeMillis) + ASSET_TOKEN_TTL_MS;
  let claims: AssetClaims;
  let fileName: string;
  let sourcePath: string | undefined;
  let fileRevision: string | undefined;
  let imageDimensions: ImageDimensions | null = null;

  switch (input.resource._tag) {
    case "media-file": {
      const resource = input.resource;
      let requestedPath = expandHomePath(resource.path, yield* HostProcess.HomeDirectory);
      const isAbsolute = path.isAbsolute(requestedPath);
      if (resource.save) {
        if (!input.ownerSaves) return yield* new AssetFileSaveError({ reason: "not_owner" });
        if (!isAbsolute && !input.workspaceRoot) {
          return yield* new AssetWorkspaceContextNotFoundError({ resource });
        }
        const file = yield* inspectFileToSave(
          path.resolve(input.workspaceRoot ?? "/", requestedPath),
        ).pipe(Effect.mapError(({ reason }) => new AssetFileSaveError({ reason })));
        const now = yield* Clock.currentTimeMillis;
        expiresAt = now + FILE_SAVE_TICKET_TTL_MS;
        const crypto = yield* Crypto.Crypto;
        const ticketId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
        registerFileSaveTicket(ticketId, expiresAt, now);
        fileName = FILE_SAVE_URL_NAME;
        fileRevision = file.fileRevision;
        const mintedBy =
          input.ownerSession ??
          Option.getOrUndefined(yield* Effect.serviceOption(E2eRequestSession.E2eRequestSession))
            ?.session;
        const trustedOwnerKey =
          mintedBy?.proofKeyThumbprint && isTrustedOwnerKey(mintedBy.proofKeyThumbprint)
            ? mintedBy.proofKeyThumbprint
            : undefined;
        claims = {
          version: 1,
          kind: "file-save",
          ticketId,
          filePath: file.filePath,
          fileName: file.fileName,
          device: file.device,
          inode: file.inode,
          fileRevision: file.fileRevision,
          ...(mintedBy !== undefined ? { sessionId: mintedBy.sessionId } : {}),
          ...(trustedOwnerKey !== undefined ? { trustedOwnerKey } : {}),
          expiresAt,
        };
        break;
      }
      const isRelativeImage =
        (!isAbsolute || resource.hostOnly) && isWorkspaceImagePreviewPath(requestedPath);
      let relativeImage: { workspaceRoot: string; relativePath: string } | undefined;
      if (!isAbsolute || isRelativeImage) {
        if (!input.workspaceRoot) {
          return yield* new AssetWorkspaceContextNotFoundError({ resource });
        }
        const workspaceRoot = yield* workspacePaths
          .normalizeWorkspaceRoot(input.workspaceRoot)
          .pipe(
            Effect.mapError(
              (cause) =>
                new AssetWorkspaceRootNormalizationError({ resource: input.resource, cause }),
            ),
          );
        if (isRelativeImage) {
          const resolved = yield* workspacePaths
            .resolveRelativePathWithinRoot({
              workspaceRoot,
              relativePath: isAbsolute
                ? path.relative(workspaceRoot, requestedPath)
                : requestedPath,
            })
            .pipe(
              Effect.mapError(
                (cause) => new AssetWorkspacePathValidationError({ resource, cause }),
              ),
            );
          requestedPath = resolved.absolutePath;
          relativeImage = { workspaceRoot, relativePath: resolved.relativePath };
        } else {
          requestedPath = path.resolve(workspaceRoot, requestedPath);
        }
      }
      const finalizeAt = (filePath: string) =>
        finalizeAbsoluteMediaFileAsset({ requestedPath: filePath, resource, expiresAt });
      const finalized = yield* (
        relativeImage
          ? finalizeAbsoluteMediaFileAsset({ requestedPath, resource, expiresAt, relativeImage })
          : finalizeAt(requestedPath)
      ).pipe(
        Effect.catchTags({
          AssetWorkspaceAssetNotFoundError: (missing) =>
            Effect.gen(function* () {
              // An image the chat already showed may have a copy after the original is gone.
              const keptCopy = viewedImageCopyPath(
                (yield* ServerConfig.ServerConfig).stateDir,
                resource.threadId,
                requestedPath,
              );
              return keptCopy === null
                ? yield* missing
                : yield* finalizeAt(keptCopy).pipe(Effect.mapError(() => missing));
            }),
        }),
      );
      claims = finalized.claims;
      fileName = finalized.fileName;
      imageDimensions = finalized.imageDimensions;
      fileRevision = finalized.fileRevision;
      break;
    }
    case "workspace-file": {
      if (!input.workspaceRoot) {
        return yield* new AssetWorkspaceContextNotFoundError({
          resource: input.resource,
        });
      }
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const finalized = yield* finalizeWorkspaceFileAsset({
        workspaceRoot,
        requestedPath: input.resource.path,
        resource: input.resource,
        expiresAt,
      });
      claims = finalized.claims;
      fileName = finalized.fileName;
      imageDimensions = finalized.imageDimensions;
      fileRevision = finalized.fileRevision;
      break;
    }
    case "draft-workspace-file": {
      // The draft names its workspace root in the resource itself; an explicit
      // root only overrides it.
      const draftWorkspaceRoot = input.workspaceRoot ?? input.resource.cwd;
      if (path.isAbsolute(input.resource.path)) {
        // An absolute draft path serves exactly like an absolute media path.
        const finalized = yield* finalizeAbsoluteMediaFileAsset({
          requestedPath: input.resource.path,
          resource: input.resource,
          expiresAt,
        });
        claims = finalized.claims;
        fileName = finalized.fileName;
        imageDimensions = finalized.imageDimensions;
        fileRevision = finalized.fileRevision;
        break;
      }
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(draftWorkspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const finalized = yield* finalizeWorkspaceFileAsset({
        workspaceRoot,
        requestedPath: input.resource.path,
        resource: input.resource,
        expiresAt,
      });
      claims = finalized.claims;
      fileName = finalized.fileName;
      imageDimensions = finalized.imageDimensions;
      fileRevision = finalized.fileRevision;
      break;
    }
    case "attachment": {
      const config = yield* ServerConfig.ServerConfig;
      const resolvePath = input.resource.original
        ? resolveAttachmentOriginalPathById
        : resolveAttachmentPathById;
      const attachmentCacheKey = `${config.attachmentsDir}\0${input.resource.original ? "1" : "0"}\0${input.resource.attachmentId}`;
      let attachmentPath: string | null = null;
      const cachedPath = lruGet(attachmentPathCache, attachmentCacheKey);
      let verifiedLstat:
        | {
            readonly isFile: () => boolean;
            readonly dev: bigint;
            readonly ino: bigint;
            readonly size: bigint;
            readonly mtimeNs: bigint;
            readonly ctimeNs: bigint;
            readonly mtimeMs: bigint;
          }
        | undefined;
      if (cachedPath !== undefined) {
        const info = yield* lstatFilePath(cachedPath).pipe(Effect.orElseSucceed(() => null));
        if (info !== null && info.isFile() && info.ino !== 0n) {
          attachmentPath = cachedPath;
          verifiedLstat = info;
        } else {
          attachmentPathCache.delete(attachmentCacheKey);
          imageMetadataCache.delete(cachedPath);
        }
      }
      if (attachmentPath === null) {
        attachmentPath = resolvePath({
          attachmentsDir: config.attachmentsDir,
          attachmentId: input.resource.attachmentId,
        });
        if (attachmentPath !== null) {
          lruSet(
            attachmentPathCache,
            attachmentCacheKey,
            attachmentPath,
            ATTACHMENT_PATH_CACHE_MAX,
          );
        }
      }
      if (!attachmentPath) {
        return yield* new AssetAttachmentNotFoundError({
          resource: input.resource,
        });
      }
      // Generic files carry their extension inside the attachment id (that
      // shape resolves the on-disk path); images do not. Videos and images
      // render inline. Other generic files download unless a viewer requests
      // a supported document or audio format inline.
      const extension = parseAttachmentFileExtension(input.resource.attachmentId);
      const isGenericFile = extension !== null;
      const claimedMimeType = input.resource.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
      const isVideo =
        claimedMimeType !== undefined && INLINE_VIDEO_MIME_TYPE_PATTERN.test(claimedMimeType);
      const isStoredImage =
        !isGenericFile &&
        claimedMimeType === mediaMimeTypeFromExtension(path.extname(attachmentPath));
      const inlinePreviewMimeType =
        input.resource.disposition === "inline" && extension !== null
          ? inlinePreviewMimeTypeForExtension(extension)
          : undefined;
      if (!isGenericFile) {
        imageDimensions =
          (yield* inspectImage(attachmentPath, true, verifiedLstat))?.dimensions ?? null;
      }
      const download = isGenericFile && !isVideo && inlinePreviewMimeType === undefined;
      // A client-named type is kept only where it cannot make the bytes render as a document.
      const mimeType =
        inlinePreviewMimeType ??
        (isVideo || isStoredImage
          ? claimedMimeType
          : download
            ? input.resource.mimeType
            : undefined);
      claims = {
        version: 1,
        kind: "attachment",
        attachmentId: input.resource.attachmentId,
        ...(download ? { download: true } : {}),
        ...(input.resource.fileName !== undefined ? { fileName: input.resource.fileName } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(input.resource.renderIntent === "mcp-app" && inlinePreviewMimeType === "text/html"
          ? { renderIntent: "mcp-app" as const }
          : {}),
        ...(input.resource.original ? { original: true } : {}),
        expiresAt,
      };
      fileName = input.resource.fileName ?? path.basename(attachmentPath);
      break;
    }
    case "project-favicon": {
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.resource.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      // A lookup in a half-cloned checkout would cache a miss that outlives the clone.
      const faviconPath = input.projectCheckoutPending
        ? null
        : yield* faviconResolver
            .resolvePath(workspaceRoot, input.projectFaviconPath ?? undefined)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AssetProjectFaviconResolutionError({
                    resource: input.resource,
                    cause,
                  }),
              ),
            );
      const isExternalOverride =
        faviconPath !== null &&
        input.projectFaviconPath !== undefined &&
        path.isAbsolute(input.projectFaviconPath) &&
        path.normalize(faviconPath) === path.normalize(input.projectFaviconPath);
      const relativePath =
        faviconPath && !isExternalOverride ? path.relative(workspaceRoot, faviconPath) : null;
      const sourceFaviconPath = isExternalOverride ? faviconPath : relativePath;
      if (sourceFaviconPath && !isProjectFaviconPath(sourceFaviconPath)) {
        return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
      }
      sourcePath = sourceFaviconPath ?? undefined;
      const canonicalFaviconPath = sourceFaviconPath
        ? yield* (
            isExternalOverride
              ? resolveCanonicalFile(sourceFaviconPath)
              : resolveCanonicalWorkspaceFile({ workspaceRoot, relativePath: sourceFaviconPath })
          ).pipe(
            Effect.mapError(
              (cause) =>
                new AssetProjectFaviconInspectionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          )
        : null;
      if (sourceFaviconPath && !canonicalFaviconPath) {
        return yield* new AssetProjectFaviconNotFoundError({
          resource: input.resource,
        });
      }
      claims =
        isExternalOverride && canonicalFaviconPath
          ? {
              version: 1,
              kind: "project-favicon-external",
              filePath: canonicalFaviconPath,
              expiresAt,
            }
          : {
              version: 1,
              kind: "project-favicon",
              workspaceRoot: yield* fileSystem.realPath(workspaceRoot).pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              ),
              relativePath,
              expiresAt,
            };
      if (sourceFaviconPath && canonicalFaviconPath) {
        const nowMs = yield* Clock.currentTimeMillis;
        const faviconStat = yield* statFilePath(canonicalFaviconPath).pipe(
          Effect.orElseSucceed(() => null),
        );
        const faviconFileRevision =
          faviconStat !== null && faviconStat.isFile() ? mediaRevisionFromStats(faviconStat) : null;
        const cachedFavicon = lruGet(faviconRevisionCache, canonicalFaviconPath);
        let revision: string;
        if (
          cachedFavicon !== undefined &&
          faviconStat !== null &&
          faviconFileRevision === cachedFavicon.fileRevision &&
          isRacyCleanStats(faviconStat, nowMs)
        ) {
          revision = cachedFavicon.revision;
        } else {
          const crypto = yield* Crypto.Crypto;
          const faviconBytes = yield* WorkspacePaths.projectFileProbe(
            fileSystem.readFile(canonicalFaviconPath),
          ).pipe(
            Effect.mapError(
              (cause) =>
                new AssetProjectFaviconInspectionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          );
          revision = yield* crypto.digest("SHA-256", faviconBytes).pipe(
            Effect.map(Hex.encode),
            Effect.mapError(
              (cause) =>
                new AssetProjectFaviconInspectionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          );
          if (faviconFileRevision !== null) {
            lruSet(
              faviconRevisionCache,
              canonicalFaviconPath,
              { fileRevision: faviconFileRevision, revision },
              FAVICON_REVISION_CACHE_MAX,
            );
          }
        }
        fileName = `${PROJECT_FAVICON_VERSION_PREFIX}${revision}-${path.basename(sourceFaviconPath)}`;
      } else {
        fileName = PROJECT_FAVICON_FALLBACK_MARKER;
      }
      break;
    }
    case "message-inline-image": {
      const image = yield* readMessageInlineImage(input.resource).pipe(
        Effect.mapError(
          (cause) => new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
        ),
      );
      if (image === null)
        return yield* new AssetWorkspaceAssetNotFoundError({ resource: input.resource });
      claims = {
        version: 1,
        kind: "message-inline-image",
        threadId: input.resource.threadId,
        itemId: input.resource.itemId,
        index: input.resource.index,
        expiresAt,
      };
      fileName = `image-${input.resource.index + 1}.${image.mimeType.slice("image/".length)}`;
      imageDimensions = readImageDimensions(image.bytes);
      break;
    }
    case "tool-output-image": {
      const image = yield* readToolOutputImage(input.resource).pipe(
        Effect.mapError(
          (cause) => new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
        ),
      );
      if (image === null) {
        return yield* new AssetWorkspaceAssetNotFoundError({ resource: input.resource });
      }
      claims = {
        version: 1,
        kind: "tool-output-image",
        threadId: input.resource.threadId,
        itemId: input.resource.itemId,
        index: input.resource.index,
        expiresAt,
      };
      // The allowed types are all `image/<extension>`.
      fileName = `image-${input.resource.index + 1}.${image.mimeType.slice("image/".length)}`;
      imageDimensions = readImageDimensions(image.bytes);
      break;
    }
    case "native-app-icon": {
      claims = {
        version: 1,
        kind: "native-app-icon",
        app: input.resource.app,
        expiresAt,
      };
      fileName = "native-app-icon.png";
      break;
    }
    case "github-media": {
      const fetchUrl = githubMediaFetchUrl(input.resource.url);
      if (fetchUrl === null) {
        return yield* new AssetGitHubMediaUrlValidationError({});
      }
      claims = {
        version: 1,
        kind: "github-media",
        url: fetchUrl,
        cwd: input.resource.cwd,
        expiresAt,
      };
      fileName = githubMediaFileName(fetchUrl);
      break;
    }
  }

  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32).pipe(
    Effect.mapError(
      (cause) =>
        new AssetSigningKeyLoadError({
          resource: input.resource,
          cause,
        }),
    ),
  );
  if (claims.kind === "project-favicon" || claims.kind === "project-favicon-external") {
    const issuedAt = yield* Clock.currentTimeMillis;
    expiresAt =
      (Math.floor(issuedAt / PROJECT_FAVICON_TOKEN_BUCKET_MS) + 2) *
      PROJECT_FAVICON_TOKEN_BUCKET_MS;
    claims = { ...claims, expiresAt };
  }
  if (claims.kind === "attachment" && claims.mimeType === "text/html") {
    // HTML pages never change, so mints in the same window sign the same URL and a reload
    // can answer it from the browser cache. Images keep a new URL per mint, since their
    // load-error retries rely on one.
    expiresAt =
      Math.ceil(expiresAt / HTML_ATTACHMENT_TOKEN_BUCKET_MS) * HTML_ATTACHMENT_TOKEN_BUCKET_MS;
    claims = { ...claims, expiresAt };
  }
  // Minted inside an end-to-end session: usable only inside one (§8.5).
  const encodedPayload = base64UrlEncode(
    E2eRequestSession.flagPayload(encodeAssetClaims(claims), yield* E2eRequestSession.isInside),
  );
  const token = `${encodedPayload}.${signPayload(encodedPayload, signingSecret)}`;
  return {
    relativeUrl: `${ASSET_ROUTE_PREFIX}/${token}/${encodeURIComponent(fileName)}`,
    expiresAt,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    ...(fileRevision !== undefined ? { fileRevision } : {}),
    ...(imageDimensions !== null ? { imageDimensions } : {}),
  };
});

export const resolveAsset = Effect.fn("AssetAccess.resolveAsset")(function* (
  token: string,
  relativePath: string,
) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment !== undefined) return null;

  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32).pipe(
    Effect.tapError((cause) => Effect.logError("Failed to load the asset signing key.", { cause })),
    Effect.orElseSucceed(() => null),
  );
  if (!signingSecret) return null;
  if (!timingSafeEqualBase64Url(signature, signPayload(encodedPayload, signingSecret))) return null;

  const claims = decodeClaims(encodedPayload);
  const now = yield* Clock.currentTimeMillis;
  if (!claims || claims.expiresAt <= now) return null;
  if (
    E2eRequestSession.isFlagged(base64UrlDecodeUtf8(encodedPayload)) &&
    !(yield* E2eRequestSession.isInside)
  ) {
    return null;
  }

  if (claims.kind === "attachment") {
    const config = yield* ServerConfig.ServerConfig;
    const resolvePath = claims.original
      ? resolveAttachmentOriginalPathById
      : resolveAttachmentPathById;
    const attachmentPath = resolvePath({
      attachmentsDir: config.attachmentsDir,
      attachmentId: claims.attachmentId,
    });
    if (!attachmentPath) return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const info = yield* optionOnNotFound(fileSystem.stat(attachmentPath)).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to inspect attachment asset.", {
          attachmentId: claims.attachmentId,
          path: attachmentPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.isSome(info) && info.value.type === "File"
      ? ({
          kind: "file",
          path: attachmentPath,
          ...(claims.download ? { download: true } : {}),
          ...(claims.fileName !== undefined ? { fileName: claims.fileName } : {}),
          ...(claims.mimeType !== undefined ? { mimeType: claims.mimeType } : {}),
          ...(claims.renderIntent === "mcp-app" ? { renderIntent: "mcp-app" as const } : {}),
        } satisfies ResolvedAsset)
      : null;
  }

  if (claims.kind === "project-favicon") {
    if (claims.relativePath === null) return null;
    const faviconPath = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: claims.workspaceRoot,
      relativePath: claims.relativePath,
    });
    return faviconPath ? yield* projectFaviconAsset(faviconPath) : null;
  }

  if (claims.kind === "project-favicon-external") {
    const faviconPath = yield* resolveCanonicalFile(claims.filePath).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to resolve canonical asset path.", {
          filePath: claims.filePath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return faviconPath === claims.filePath ? yield* projectFaviconAsset(faviconPath) : null;
  }

  if (claims.kind === "github-media") {
    return {
      kind: "github-media",
      url: claims.url,
      cwd: claims.cwd,
      expiresAt: claims.expiresAt,
    } satisfies ResolvedAsset;
  }

  if (claims.kind === "message-inline-image") {
    const image = yield* readMessageInlineImage(claims).pipe(Effect.orElseSucceed(() => null));
    return image ? ({ kind: "bytes", ...image } satisfies ResolvedAsset) : null;
  }

  if (claims.kind === "tool-output-image") {
    const image = yield* readToolOutputImage(claims).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to read tool output image.", {
          threadId: claims.threadId,
          itemId: claims.itemId,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return image ? ({ kind: "bytes", ...image } satisfies ResolvedAsset) : null;
  }

  if (claims.kind === "native-app-icon") {
    const nativeAppIconResolver = yield* NativeAppIconResolver.NativeAppIconResolver;
    const iconPath = yield* nativeAppIconResolver.resolve(claims.app);
    return iconPath ? ({ kind: "file", path: iconPath } satisfies ResolvedAsset) : null;
  }

  const decodedPath = decodeRelativePath(relativePath);
  if (decodedPath === null) return null;
  if (claims.kind === "file-save") {
    if (decodedPath !== FILE_SAVE_URL_NAME) return null;
    if (claims.trustedOwnerKey !== undefined && !isTrustedOwnerKey(claims.trustedOwnerKey)) {
      return null;
    }
    const inside = Option.getOrUndefined(
      yield* Effect.serviceOption(E2eRequestSession.E2eRequestSession),
    );
    const auth = Option.getOrUndefined(
      yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth),
    );
    if (claims.sessionId === undefined) {
      if (inside !== undefined || auth !== undefined) return null;
    } else if (inside !== undefined) {
      if (inside.session.sessionId !== claims.sessionId) return null;
      if (!claims.sessionId.startsWith("e2e-device:")) {
        const sessions = Option.getOrUndefined(
          yield* Effect.serviceOption(SessionStore.SessionStore),
        );
        if (sessions !== undefined) {
          const active = yield* sessions.isSessionActive(
            AuthSessionId.make(claims.sessionId),
            inside.session.proofKeyThumbprint,
          );
          if (!active) return null;
        }
      }
    } else if (auth !== undefined) {
      const request = Option.getOrUndefined(
        yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest),
      );
      if (request === undefined) return null;
      const caller = yield* auth
        .authenticateHttpRequest(request)
        .pipe(Effect.orElseSucceed(() => null));
      if (caller === null || caller.sessionId !== claims.sessionId) return null;
    } else {
      const sessions = Option.getOrUndefined(
        yield* Effect.serviceOption(SessionStore.SessionStore),
      );
      if (sessions !== undefined) {
        const active = yield* sessions.isSessionActive(
          AuthSessionId.make(claims.sessionId),
          claims.trustedOwnerKey,
        );
        if (!active) return null;
      }
    }
    if (!consumeFileSaveTicket(claims.ticketId, now)) return null;
    return yield* openFileToSave(claims);
  }
  const path = yield* Path.Path;
  if (claims.kind === "media-file-exact") {
    if (decodedPath !== path.basename(claims.filePath)) return null;
    const canonicalFile = yield* resolveCanonicalFile(claims.filePath).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to resolve canonical media path.", {
          filePath: claims.filePath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    if (canonicalFile !== claims.filePath) return null;
    const mimeType =
      hostPreviewMimeTypeFromExtension(path.extname(canonicalFile)) ?? claims.pictureType;
    if (!mimeType) return null;
    const file = yield* openMediaFile(canonicalFile, claims).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to open canonical media file.", { filePath: canonicalFile, cause }),
      ),
      Effect.orElseSucceed(() => null),
    );
    // The file may have been written over since its link was made.
    if (
      file &&
      claims.pictureType !== undefined &&
      (yield* readImageDimensionsFromOpenFile(canonicalFile, file)) === null
    )
      return null;
    return file
      ? ({ kind: "file", path: canonicalFile, mimeType, file } satisfies ResolvedAsset)
      : null;
  }
  if (claims.kind === "workspace-file-exact") {
    if (decodedPath !== path.basename(claims.relativePath)) return null;
    const exactWorkspaceFile = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: claims.workspaceRoot,
      relativePath: claims.relativePath,
    });
    return exactWorkspaceFile && isWorkspacePreviewEntryPath(exactWorkspaceFile)
      ? ({
          kind: "file",
          path: exactWorkspaceFile,
          workspaceHtmlScriptsAllowed: false,
        } satisfies ResolvedAsset)
      : null;
  }
  const segments = decodedPath.split(/[\\/]/);
  if (
    decodedPath.length === 0 ||
    decodedPath.includes("\0") ||
    segments.some((segment) => segment === "." || segment === ".." || segment.startsWith(".")) ||
    !PREVIEW_ASSET_EXTENSIONS.has(path.extname(decodedPath).toLowerCase())
  ) {
    return null;
  }
  const joinedRelativePath =
    claims.baseRelativePath === "." ? decodedPath : path.join(claims.baseRelativePath, decodedPath);
  const workspaceFile = yield* resolveCanonicalWorkspaceFileForRequest({
    workspaceRoot: claims.workspaceRoot,
    relativePath: joinedRelativePath,
    previewFolder: claims.baseRelativePath,
    isEntry: decodedPath === (claims.entryFileName ?? claims.scriptsAllowedFile),
  });
  yield* notePageFile(claims, workspaceFile ?? path.join(claims.workspaceRoot, joinedRelativePath));
  // A symlink may have been repointed since the URL was signed.
  return workspaceFile && PREVIEW_ASSET_EXTENSIONS.has(path.extname(workspaceFile).toLowerCase())
    ? ({
        kind: "file",
        path: workspaceFile,
        workspaceHtmlScriptsAllowed: decodedPath === claims.scriptsAllowedFile,
      } satisfies ResolvedAsset)
    : null;
});
