import {
  ChatAttachmentId,
  isProviderSendTurnSupportedImageMimeType,
  type OrchestrationV2AppThreadLineage,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  USER_INPUT_MAX_IMAGE_BYTES,
  USER_INPUT_MAX_IMAGES,
  type ChatAttachment,
  type ThreadId,
  type UserInputImage,
} from "@t3tools/contracts";
import { isKnownBotThread } from "@t3tools/provider-core/server/orchestrationInstructions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { fileMimeType } from "@t3tools/shared/video";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Mime from "effect/http/Mime";

import {
  attachmentFileExtension,
  attachmentRelativePath,
  chatAttachmentStableKey,
  classifyAttachmentStoreRelativeSegments,
  createAttachmentId,
  createDeterministicAttachmentId,
  parseAttachmentFileThreadSegment,
  partialAttachmentPath,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { IMAGE_TYPE_HEADER_BYTES, sniffImageMimeType } from "../imageMime.ts";
import {
  AttachmentClaimError,
  releaseClaimedAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import {
  directoryIdentitiesAbove,
  directoryIdentity,
  openMediaFile,
  readMediaFileBytes,
  readMediaFileHeader,
  sameMediaContents,
  statMediaFile,
  streamMediaFile,
} from "./MediaFile.ts";

export type AttachmentTreeNode = {
  readonly id: ThreadId;
  readonly lineage: OrchestrationV2AppThreadLineage;
};

/**
 * Every thread in `caller`'s local tree (itself, subagents, workflow siblings, and forks sharing
 * `lineage.rootThreadId`, plus any direct local ancestors). Non-bot callers never admit bot chats.
 */
export const treeAttachmentThreadIds = Effect.fn("LocalFileAttachments.treeAttachmentThreadIds")(
  function* <E>(
    threads: {
      readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<AttachmentTreeNode | null, E>;
      readonly getThreadLineageNode?: (
        threadId: ThreadId,
      ) => Effect.Effect<AttachmentTreeNode | null, E>;
      readonly getShellSnapshot?: (options?: {
        readonly subagentFamilyOf?: ThreadId;
        readonly excludeSubagents?: boolean;
        readonly skipSessionBoxReads?: boolean;
      }) => Effect.Effect<{ readonly threads: ReadonlyArray<AttachmentTreeNode> }, E>;
    },
    caller: AttachmentTreeNode,
    extraThreadIds: Iterable<ThreadId> = [],
  ): Effect.fn.Return<ReadonlySet<ThreadId>> {
    const allowed = new Set<ThreadId>(extraThreadIds);
    allowed.add(caller.id);
    const callerLineage: OrchestrationV2AppThreadLineage | undefined = caller.lineage;
    if (callerLineage === undefined) return allowed;
    const callerIsBot = isKnownBotThread(caller.id);
    const admit = (id: ThreadId) => {
      if (callerIsBot || !isKnownBotThread(id)) allowed.add(id);
    };
    admit(callerLineage.rootThreadId);

    const readNode: (threadId: ThreadId) => Effect.Effect<AttachmentTreeNode | null, E> =
      Object.hasOwn(threads, "getThreadLineageNode") &&
      typeof threads.getThreadLineageNode === "function"
        ? threads.getThreadLineageNode
        : threads.getThreadShell;
    let current: AttachmentTreeNode | null = caller;
    for (let depth = 0; current !== null && depth < 64; depth++) {
      const lineage: OrchestrationV2AppThreadLineage | undefined = current.lineage;
      if (lineage === undefined) break;
      const parentThreadId: ThreadId | null = lineage.parentThreadId;
      if (parentThreadId === null || lineage.parentEnvironmentId !== undefined) break;
      admit(parentThreadId);
      const nextNode: AttachmentTreeNode | null = yield* readNode(parentThreadId).pipe(
        Effect.orElseSucceed((): AttachmentTreeNode | null => null),
      );
      current = nextNode;
    }

    if (
      Object.hasOwn(threads, "getShellSnapshot") &&
      typeof threads.getShellSnapshot === "function"
    ) {
      const readSnapshot = threads.getShellSnapshot;
      const empty = { threads: [] as ReadonlyArray<AttachmentTreeNode> };
      const [subagents, rootsAndForks] = yield* Effect.all([
        readSnapshot({ subagentFamilyOf: caller.id, skipSessionBoxReads: true }).pipe(
          Effect.orElseSucceed(() => empty),
        ),
        readSnapshot({ excludeSubagents: true, skipSessionBoxReads: true }).pipe(
          Effect.orElseSucceed(() => empty),
        ),
      ]);
      for (const node of [...subagents.threads, ...rootsAndForks.threads]) {
        if (node.lineage?.rootThreadId === callerLineage.rootThreadId) {
          admit(node.id);
        }
      }
    }
    return allowed;
  },
);

export type AllowedAttachmentThreadIds = Iterable<ThreadId> | Effect.Effect<ReadonlySet<ThreadId>>;

export type CallerAttachmentAccess = {
  /**
   * True when the caller is shared with a guest, linked to another chat, or its sharing state
   * could not be read: unowned loose/subfolder files in `attachmentsDir` are refused.
   */
  readonly shared: boolean;
  /** Chats whose finalized `<threadSegment>-<uuid>` files in `attachmentsDir` are readable. */
  readonly allowedThreadIds: Iterable<ThreadId>;
};

export type AttachmentAccessInput = CallerAttachmentAccess | Effect.Effect<CallerAttachmentAccess>;

export type ResolvedAttachmentAccess = {
  readonly shared: boolean;
  readonly allowedSegments: ReadonlySet<string>;
};

/** Lazily loads and caches `shared` + allowed attachment thread segments once per batch. */
export function makeAttachmentAccessLoader(input: {
  readonly ownerThreadId: ThreadId;
  readonly shared?: boolean;
  readonly allowedAttachmentThreadIds?: AllowedAttachmentThreadIds;
  readonly attachmentAccess?: AttachmentAccessInput;
}): Effect.Effect<ResolvedAttachmentAccess> {
  let cached: ResolvedAttachmentAccess | undefined;
  return Effect.gen(function* () {
    if (cached !== undefined) return cached;
    let shared = input.shared ?? false;
    let ids: Iterable<ThreadId>;
    if (input.attachmentAccess !== undefined) {
      const resolved = Effect.isEffect(input.attachmentAccess)
        ? yield* input.attachmentAccess
        : input.attachmentAccess;
      shared = input.shared ?? resolved.shared;
      ids = resolved.allowedThreadIds;
    } else if (input.allowedAttachmentThreadIds !== undefined) {
      ids = Effect.isEffect(input.allowedAttachmentThreadIds)
        ? yield* input.allowedAttachmentThreadIds
        : input.allowedAttachmentThreadIds;
    } else {
      ids = [input.ownerThreadId];
    }
    cached = {
      shared,
      allowedSegments: new Set(
        [input.ownerThreadId, ...ids]
          .map((id) => toSafeThreadAttachmentSegment(id))
          .filter((segment): segment is string => segment !== null),
      ),
    };
    return cached;
  });
}

export type AttachmentSourceDecision = "allowed" | "outside" | "private" | "shared_only_own";

/**
 * Shared containment and privacy rule for `copyToThread` and `show_card` on a `realPath`-resolved
 * `source`, matching `storeQuestionImages`:
 * - Inside `attachmentsDir` (loose or in subfolders): private/staging/pending/partial/picture files
 *   are refused for everyone; `<threadSegment>-<uuid>` files require a chat in the caller's tree;
 *   other unowned files are allowed for unshared chats and refused for shared/linked callers
 *   (unless inside the caller's own narrower workspace).
 * - Outside `attachmentsDir`: must sit inside the caller's workspace, and if inside `stateDir` or
 *   `secretsDir` the workspace must be narrower than that private folder (e.g. a bot's workspace).
 */
export const checkAttachmentSourceAccess = Effect.fn(
  "LocalFileAttachments.checkAttachmentSourceAccess",
)(function* (input: {
  readonly path: Path.Path;
  readonly source: string;
  readonly storeIdentity: string | null;
  readonly workspaceIdentity: string | null;
  readonly privateFolders: ReadonlySet<string>;
  readonly callerSegment: string | null;
  readonly loadAccess: Effect.Effect<ResolvedAttachmentAccess>;
}) {
  const above = yield* directoryIdentitiesAbove(input.source);
  const inStore = input.storeIdentity === null ? -1 : above.indexOf(input.storeIdentity);
  const inWorkspace =
    input.workspaceIdentity === null ? -1 : above.indexOf(input.workspaceIdentity);
  if (inStore >= 0) {
    const segments: string[] = [];
    let current = input.source;
    for (let depth = 0; depth <= inStore; depth++) {
      segments.unshift(input.path.basename(current));
      current = input.path.dirname(current);
    }
    const classified = classifyAttachmentStoreRelativeSegments(segments);
    if (classified.kind === "private") return "private" as const;
    if (classified.kind === "thread") {
      if (input.callerSegment !== null && classified.threadSegment === input.callerSegment) {
        return "allowed" as const;
      }
      const { allowedSegments } = yield* input.loadAccess;
      return allowedSegments.has(classified.threadSegment)
        ? ("allowed" as const)
        : ("private" as const);
    }
    if (inWorkspace >= 0 && inWorkspace < inStore) return "allowed" as const;
    const { shared } = yield* input.loadAccess;
    return shared ? ("shared_only_own" as const) : ("allowed" as const);
  }
  if (inWorkspace < 0) return "outside" as const;
  const inPrivate = above.findIndex((folder) => input.privateFolders.has(folder));
  const ownWorkspace = inWorkspace >= 0 && inWorkspace < inPrivate;
  if (inPrivate >= 0 && !ownWorkspace) return "private" as const;
  return "allowed" as const;
});

export class LocalFileAttachments extends Context.Service<
  LocalFileAttachments,
  {
    readonly copyToThread: (input: {
      readonly workspaceRoot: string;
      readonly threadId: ThreadId;
      /** Workflow retries can supply files from the original accepted turn. */
      readonly paths: ReadonlyArray<string | ChatAttachment>;
      /** Private transfer staging. Source paths still resolve against the normal roots. */
      readonly stagingDirectory?: string;
      /** The chat initiating the copy; defaults to `threadId` when omitted. */
      readonly callerThreadId?: ThreadId;
      /**
       * Whether the caller is linked to another chat (or sharing could not be read),
       * refusing unowned loose/subfolder files in `attachmentsDir`.
       */
      readonly shared?: boolean;
      /**
       * Chats whose stored attachments this call may read (the caller's own tree), evaluated
       * only when a path resolves inside `attachmentsDir`. Defaults to `[callerThreadId ?? threadId]`.
       */
      readonly allowedAttachmentThreadIds?: AllowedAttachmentThreadIds;
      /** Combined `shared` + `allowedThreadIds` check, evaluated lazily for `attachmentsDir` files. */
      readonly attachmentAccess?: AttachmentAccessInput;
    }) => Effect.Effect<
      {
        readonly attachments: ReadonlyArray<ChatAttachment>;
        readonly discard: Effect.Effect<void>;
      },
      AttachmentClaimError
    >;
    /**
     * Copies the pictures an agent put on an ask_user card into the chat's store. `key`
     * identifies the card, so a retried ask reuses the same ids and files.
     *
     * The server reads these with its own access, so the agent's path alone decides nothing.
     * No chat may show another chat's attachments or anything else in this server's state
     * folder, except its own attachments, its own workspace (a bot's is kept there) and the
     * preview screenshots saved there. Links are resolved before the check, and a file with a
     * second hard link is refused.
     */
    readonly storeQuestionImages: (input: {
      readonly threadId: ThreadId;
      readonly key: string;
      readonly paths: ReadonlyArray<string>;
      /** The chat's own folder, when known. */
      readonly workspaceRoot: string | null;
      /**
       * The chat is shared with a guest or linked to another computer, or its sharing state
       * could not be read: its pictures come from its workspace or its own attachments only.
       * The owner's other chats may also show a picture from a temp folder or one of his folders.
       */
      readonly shared: boolean;
      /**
       * Chats whose stored attachments this call may read (the caller's own tree), evaluated
       * only when a path resolves inside `attachmentsDir`. Defaults to `[threadId]`.
       */
      readonly allowedAttachmentThreadIds?: AllowedAttachmentThreadIds;
      /** Combined `shared` + `allowedThreadIds` check, evaluated lazily for `attachmentsDir` files. */
      readonly attachmentAccess?: AttachmentAccessInput;
    }) => Effect.Effect<ReadonlyArray<UserInputImage>, AttachmentClaimError>;
  }
>()("t3/assets/LocalFileAttachments") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const { attachmentsDir, browserArtifactsDir, secretsDir, stateDir } =
    yield* ServerConfig.ServerConfig;
  const unreadable = () =>
    new AttachmentClaimError({
      message: "Attach a regular file inside your workspace or the attachments directory.",
    });
  const contains = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  const copyToThread: LocalFileAttachments["Service"]["copyToThread"] = Effect.fn(
    "LocalFileAttachments.copyToThread",
  )(function* (input) {
    if (input.paths.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS)
      return yield* new AttachmentClaimError({ message: "Too many attachment paths." });
    const store = yield* fs.realPath(attachmentsDir).pipe(Effect.mapError(unreadable));
    const storeIdentity = yield* directoryIdentity(attachmentsDir);
    const privateFolders = new Set(
      [
        storeIdentity,
        yield* directoryIdentity(stateDir),
        yield* directoryIdentity(secretsDir),
      ].filter((id): id is string => id !== null),
    );
    const workspace = yield* fs.realPath(input.workspaceRoot).pipe(Effect.option);
    const workspaceIdentity = yield* directoryIdentity(input.workspaceRoot);
    const canonicalRoots = Option.isSome(workspace) ? [workspace.value, store] : [store];
    const requestedRoots = [input.workspaceRoot, attachmentsDir, ...canonicalRoots];
    const ownerThreadId = input.callerThreadId ?? input.threadId;
    const ownerSegment = toSafeThreadAttachmentSegment(ownerThreadId);
    const privateAttachment = () =>
      new AttachmentClaimError({
        message: "Attachment belongs to another chat or to SSHCode's private files.",
      });
    const sharedOnlyOwn = () =>
      new AttachmentClaimError({
        message:
          "A shared or linked chat can only attach files from its workspace or its own attachments.",
      });
    const loadAccess = makeAttachmentAccessLoader({
      ownerThreadId,
      ...(input.shared === undefined ? {} : { shared: input.shared }),
      ...(input.allowedAttachmentThreadIds === undefined
        ? {}
        : { allowedAttachmentThreadIds: input.allowedAttachmentThreadIds }),
      ...(input.attachmentAccess === undefined ? {} : { attachmentAccess: input.attachmentAccess }),
    });
    const copies: string[] = [];
    const discard = releaseClaimedAttachments(copies).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    let total = 0;
    const attachments = yield* Effect.forEach(input.paths, (requested) =>
      Effect.scoped(
        Effect.gen(function* () {
          const requestedPath =
            typeof requested === "string"
              ? path.resolve(input.workspaceRoot, expandHomePath(requested, home))
              : resolveAttachmentPath({ attachmentsDir: store, attachment: requested });
          if (!requestedPath || !requestedRoots.some((root) => contains(root, requestedPath)))
            return yield* unreadable();
          /** Why a file the caller may read cannot be attached. Staged copies add the path below. */
          const unusable = (why: string) =>
            new AttachmentClaimError({
              message:
                input.stagingDirectory === undefined && typeof requested === "string"
                  ? `Could not attach "${requested}": ${why}`
                  : why,
            });
          const source = yield* fs
            .realPath(requestedPath)
            .pipe(
              Effect.mapError((error) =>
                error.reason._tag === "NotFound" && contains(input.workspaceRoot, requestedPath)
                  ? unusable("It does not exist.")
                  : unreadable(),
              ),
            );
          if (!canonicalRoots.some((root) => contains(root, source))) return yield* unreadable();
          const decision = yield* checkAttachmentSourceAccess({
            path,
            source,
            storeIdentity,
            workspaceIdentity,
            privateFolders,
            callerSegment: ownerSegment,
            loadAccess,
          }).pipe(Effect.mapError(unreadable));
          if (decision === "outside") return yield* unreadable();
          if (decision === "private") return yield* privateAttachment();
          if (decision === "shared_only_own") return yield* sharedOnlyOwn();
          const file = yield* openMediaFile(source).pipe(Effect.mapError(unreadable));
          if (!file) return yield* unusable("It is not a regular file.");
          if (file.info.nlink !== 1n)
            return yield* unusable("It has a second hard link; attach a copy.");
          if (file.info.size < 1n) return yield* unusable("It is empty.");
          const name =
            typeof requested === "string" ? path.basename(requestedPath) : requested.name;
          const extension = attachmentFileExtension(name);
          const namedMimeType =
            hostPreviewMimeTypeFromExtension(extension) ??
            fileMimeType({
              name,
              mimeType: Option.getOrElse(Mime.getType(name), () => "application/octet-stream"),
            });
          const image = isProviderSendTurnSupportedImageMimeType(namedMimeType);
          // A model refuses a picture sent under a type its bytes do not have.
          const mimeType = image
            ? ((yield* readMediaFileHeader(source, file, IMAGE_TYPE_HEADER_BYTES).pipe(
                Effect.map(sniffImageMimeType),
                Effect.mapError(unreadable),
              )) ?? namedMimeType)
            : namedMimeType;
          const sizeBytes = Number(file.info.size);
          total += sizeBytes;
          if (
            (image && sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) ||
            total > PROVIDER_SEND_TURN_MAX_FILE_BYTES
          )
            return yield* new AttachmentClaimError({
              message: "Local attachments allow 10 MiB per image and 50 MiB total.",
            });
          // Only a plain file's id names its extension; a picture is found by its type's own.
          const id = createAttachmentId(input.threadId, image ? undefined : extension);
          if (!id)
            return yield* new AttachmentClaimError({
              message: "This file could not be added to the chat. Attach it again.",
            });
          const attachment: ChatAttachment = {
            id: ChatAttachmentId.make(id),
            type: image ? "image" : "file",
            name,
            mimeType,
            sizeBytes,
          };
          const destination = resolveAttachmentPath({ attachmentsDir: store, attachment });
          const bytes = streamMediaFile(file, 0n, file.info.size);
          if (!destination || !bytes) return yield* unreadable();
          const copyError = () =>
            new AttachmentClaimError({ message: "Could not copy the local attachment." });
          const output = yield* fs
            .open(destination, { flag: "wx", mode: 0o600 })
            .pipe(Effect.mapError(copyError));
          copies.push(destination);
          const changed = () =>
            new AttachmentClaimError({ message: "Attachment changed while it was being copied." });
          // Check the source while the stream still owns its open descriptor.
          let remaining = sizeBytes;
          yield* Stream.runForEach(bytes, (chunk) => {
            remaining -= chunk.byteLength;
            const write = output.writeAll(chunk);
            if (remaining !== 0) return write;
            return Effect.gen(function* () {
              const after = yield* statMediaFile(source, file);
              if (!sameMediaContents(file.info, after)) return yield* changed();
              yield* write;
            });
          }).pipe(
            Effect.catchTags({ MediaFileCutShortError: () => Effect.fail(changed()) }),
            Effect.mapError((error) =>
              error._tag === "AttachmentClaimError" ? error : copyError(),
            ),
          );
          const stored = yield* output.stat.pipe(Effect.mapError(copyError));
          if (stored.size !== file.info.size) return yield* changed();
          return attachment;
        }),
      ),
    ).pipe(Effect.onError(() => discard));
    return { attachments, discard };
  });
  const storeQuestionImages: LocalFileAttachments["Service"]["storeQuestionImages"] = Effect.fn(
    "LocalFileAttachments.storeQuestionImages",
  )(function* (input) {
    if (input.paths.length > USER_INPUT_MAX_IMAGES)
      return yield* new AttachmentClaimError({
        message: `A card can show up to ${USER_INPUT_MAX_IMAGES} images; it has ${input.paths.length}.`,
      });
    const store = yield* directoryIdentity(attachmentsDir);
    const screenshots = yield* directoryIdentity(browserArtifactsDir);
    const privateFolders = new Set([
      store,
      yield* directoryIdentity(stateDir),
      yield* directoryIdentity(secretsDir),
    ]);
    const workspace =
      input.workspaceRoot === null ? null : yield* directoryIdentity(input.workspaceRoot);
    const ownerSegment = toSafeThreadAttachmentSegment(input.threadId);
    const loadAccess = makeAttachmentAccessLoader({
      ownerThreadId: input.threadId,
      shared: input.shared,
      ...(input.allowedAttachmentThreadIds === undefined
        ? {}
        : { allowedAttachmentThreadIds: input.allowedAttachmentThreadIds }),
      ...(input.attachmentAccess === undefined ? {} : { attachmentAccess: input.attachmentAccess }),
    });
    // Distinct paths copy once; an image reused on the card shares its attachment.
    const stored = new Map<string, UserInputImage>();
    for (const requested of input.paths) {
      if (stored.has(requested)) continue;
      const invalid = (reason: string) =>
        new AttachmentClaimError({ message: `Image ${requested}: ${reason}` });
      if (!path.isAbsolute(requested)) return yield* invalid("use an absolute path.");
      const source = yield* fs
        .realPath(requested)
        .pipe(Effect.mapError(() => invalid("not found.")));
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const above = yield* directoryIdentitiesAbove(source);
          let own = false;
          if (store !== null && above[0] === store) {
            const fileSegment = parseAttachmentFileThreadSegment(path.basename(source));
            if (fileSegment !== null) {
              if (ownerSegment !== null && fileSegment === ownerSegment) {
                own = true;
              } else {
                const { allowedSegments } = yield* loadAccess;
                own = allowedSegments.has(fileSegment);
              }
            }
          }
          if (!own) {
            const inWorkspace = workspace === null ? -1 : above.indexOf(workspace);
            if (input.shared && inWorkspace < 0)
              return yield* invalid(
                "a linked chat shows pictures only from its workspace or its own attachments.",
              );
            const inPrivate = above.findIndex((folder) => privateFolders.has(folder));
            // preview_snapshot saves the screenshots it hands to agents in the state folder.
            const screenshot = !input.shared && above[0] === screenshots;
            // The nearer folder decides: a bot's workspace is inside the state folder, while a
            // workspace as wide as the home folder contains it.
            const ownWorkspace = inWorkspace >= 0 && inWorkspace < inPrivate;
            if (inPrivate >= 0 && !screenshot && !ownWorkspace)
              return yield* invalid("belongs to another chat or to SSHCode's private files.");
          }
          const file = yield* openMediaFile(source);
          if (!file) return yield* invalid("not a regular file.");
          if (file.info.nlink !== 1n) return yield* invalid("has a second hard link.");
          if (file.info.size > BigInt(USER_INPUT_MAX_IMAGE_BYTES))
            return yield* invalid("larger than 8 MB.");
          return yield* readMediaFileBytes(source, file);
        }),
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "AttachmentClaimError" ? error : invalid("could not be read."),
        ),
      );
      const mimeType = sniffImageMimeType(bytes);
      if (mimeType === null) return yield* invalid("not a PNG, JPEG, WebP or GIF image.");
      const id = createDeterministicAttachmentId(
        input.threadId,
        chatAttachmentStableKey(input.key, 0, bytes),
      );
      if (id === null)
        return yield* new AttachmentClaimError({
          message: "This file could not be added to the chat. Attach it again.",
        });
      const name = path.basename(requested).trim().slice(0, 255) || "image";
      const attachment = {
        type: "image" as const,
        id: ChatAttachmentId.make(id),
        name,
        mimeType,
        sizeBytes: bytes.byteLength,
      };
      // Written whole and private, then renamed: a link planted at the name is replaced, not followed.
      const destination = path.join(attachmentsDir, attachmentRelativePath(attachment)!);
      const partial = partialAttachmentPath(destination);
      yield* Effect.scoped(
        fs
          .open(partial, { flag: "wx", mode: 0o600 })
          .pipe(Effect.flatMap((output) => output.writeAll(bytes))),
      ).pipe(
        Effect.andThen(fs.rename(partial, destination)),
        Effect.onError(() => fs.remove(partial, { force: true }).pipe(Effect.ignore)),
        Effect.mapError(() => invalid("could not be copied into the chat.")),
      );
      const size = readImageDimensions(bytes);
      stored.set(requested, {
        attachmentId: attachment.id,
        name,
        mimeType,
        ...(size === null ? {} : { width: size.width, height: size.height }),
      });
    }
    return input.paths.map((requested) => stored.get(requested)!);
  });
  return LocalFileAttachments.of({ copyToThread, storeQuestionImages });
});

export const layer = Layer.effect(LocalFileAttachments, make);
