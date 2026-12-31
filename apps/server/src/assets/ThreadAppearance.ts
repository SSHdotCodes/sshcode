// @effect-diagnostics nodeBuiltinImport:off -- Publish a new private file before its metadata event commits.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import {
  CommandId,
  isLiveSubagentShell,
  ThreadAppearanceError,
  THREAD_PICTURE_MAX_BYTES,
  type ThreadAppearanceCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { BackgroundChoresDelay, forkParkedChore } from "../serverActivation.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import {
  threadPictureMimeType,
  detectThreadPicture,
  listThreadPictureCandidates,
  readThreadPictureFile,
} from "./threadPictures.ts";

const extensions = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/x-icon": "ico",
} as const;
const ACTIVE_SCAN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type Shell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "worktreePath" | "title" | "detectedPicture" | "deletedAt"
> &
  Partial<
    Pick<
      OrchestrationV2ThreadShell,
      | "appearance"
      | "archivedAt"
      | "updatedAt"
      | "activityLastAt"
      | "lineage"
      | "activityRunStatus"
      | "status"
      | "pendingRuntimeRequest"
      | "pendingBackgroundTasks"
    >
  >;

export interface ScheduleThreadPicturesOptions {
  /** Set when a chat was explicitly opened or just became active. */
  readonly onDemand?: boolean;
}

type Job = {
  shell: Shell;
  root: string | undefined;
  force: boolean;
  onDemand: boolean;
  urgent: boolean;
};

function hasChosenPicture(shell: Shell): boolean {
  const chosen = shell.appearance?.picture;
  return chosen !== undefined && chosen.kind !== "auto";
}

function isEligibleForBulkScan(
  shell: Shell,
  now: number,
  pictureExists: (assetId: string) => boolean,
): boolean {
  if (shell.deletedAt != null || shell.archivedAt != null) return false;
  if (shell.lineage?.relationshipToParent === "subagent") {
    const isLive =
      shell.status !== undefined &&
      shell.pendingRuntimeRequest !== undefined &&
      isLiveSubagentShell({
        activityRunStatus: shell.activityRunStatus,
        status: shell.status,
        pendingRuntimeRequest: shell.pendingRuntimeRequest,
        pendingBackgroundTasks: shell.pendingBackgroundTasks,
      });
    if (!isLive) return false;
  }
  const activity = shell.activityLastAt ?? shell.updatedAt;
  if (activity != null && now - DateTime.toEpochMillis(activity) > ACTIVE_SCAN_WINDOW_MS) {
    return false;
  }
  return shell.detectedPicture == null || !pictureExists(shell.detectedPicture.assetId);
}

function revisionPrefix(bytes: Buffer) {
  return "picture~" + NodeCrypto.createHash("sha256").update(bytes).digest("hex") + "~";
}

async function publishPicture(
  dir: string,
  assetId: string,
  bytes: Buffer,
  mimeType: keyof typeof extensions,
) {
  const file = NodePath.join(dir, assetId + "." + extensions[mimeType]);
  await NodeFSP.mkdir(dir, { recursive: true });
  const handle = await NodeFSP.open(file, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
  } catch (cause) {
    await handle.close();
    await NodeFSP.rm(file, { force: true });
    throw cause;
  }
  await handle.close();
  return file;
}

export class ThreadAppearance extends Context.Service<
  ThreadAppearance,
  {
    readonly schedule: (
      shells: ReadonlyArray<Shell>,
      projects?: ReadonlyArray<OrchestrationProjectShell>,
      options?: ScheduleThreadPicturesOptions,
    ) => Effect.Effect<void>;
    readonly command: (
      input: ThreadAppearanceCommand,
    ) => Effect.Effect<void, ThreadAppearanceError>;
  }
>()("t3/assets/ThreadAppearance") {}

export const layer = Layer.effect(
  ThreadAppearance,
  Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const projections = yield* Projections.ProjectionStoreV2;
    const projects = yield* Projects.ProjectStoreV2;
    const config = yield* ServerConfig.ServerConfig;
    // Revisions are never reused after replacement. A delayed cleanup from an older
    // edit therefore cannot unlink a newer pick, including a return to the same bytes.
    const publish = <A, E>(
      bytes: Buffer,
      mime: keyof typeof extensions,
      accept: (assetId: string) => Effect.Effect<A, E>,
    ) => {
      const id = revisionPrefix(bytes) + NodeCrypto.randomUUID();
      return Effect.acquireUseRelease(
        Effect.tryPromise(() => publishPicture(config.attachmentsDir, id, bytes, mime)),
        () => accept(id),
        (file, exit) =>
          exit._tag === "Failure"
            ? Effect.tryPromise(() => NodeFSP.rm(file, { force: true })).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.uninterruptible);
    };
    // Cache the candidate filename listing once per folder path and rank per chat title.
    const folderListings = yield* Cache.make({
      capacity: 512,
      timeToLive: "1 hour",
      lookup: (root: string) => Effect.tryPromise(() => listThreadPictureCandidates(root)),
    });
    // A picture whose file is gone is looked for again, so the chat gets its logo back.
    const knownPictures = new Set<string>();
    const pictureExists = (assetId: string) => {
      if (knownPictures.has(assetId)) return true;
      if (
        !resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: assetId,
        })
      )
        return false;
      knownPictures.add(assetId);
      return true;
    };
    const wake = yield* Queue.sliding<void>(1);
    const urgentIds: ThreadId[] = [];
    const backgroundIds: ThreadId[] = [];
    // The first list can queue thousands of file and chat lookups. Give the
    // list and resumed agents a head start, but let automatic pictures arrive
    // before the other chores. Explicit requests still wake the worker at once.
    const delay = Duration.min(yield* BackgroundChoresDelay, Duration.seconds(10));
    let scanInBackground = false;
    yield* forkParkedChore(
      Effect.sync(() => {
        scanInBackground = true;
        if (backgroundIds.length > 0) Queue.offerUnsafe(wake, undefined);
      }),
    ).pipe(Effect.provideService(BackgroundChoresDelay, delay));
    const pending = new Map<ThreadId, Job>();
    const last = new Map<
      ThreadId,
      { root: string | undefined; worktree: string | null; projectId: string; at: number }
    >();
    const enqueue = (
      shell: Shell,
      root: string | undefined,
      now: number,
      options?: { readonly force?: boolean; readonly onDemand?: boolean },
    ) => {
      const force = options?.force === true;
      const onDemand = options?.onDemand === true;
      if (shell.deletedAt != null) return;
      if (!force && hasChosenPicture(shell)) return;
      if (!force && !onDemand && !isEligibleForBulkScan(shell, now, pictureExists)) return;

      // Promote an already-queued background job to urgent BEFORE applying the 1h throttle.
      const already = pending.get(shell.id);
      const urgent = force || onDemand || already?.urgent === true;
      if (already && urgent && !already.urgent) {
        pending.set(shell.id, {
          ...already,
          root: root ?? already.root,
          force: force || already.force,
          onDemand: onDemand || already.onDemand,
          urgent: true,
        });
        urgentIds.push(shell.id);
        Queue.offerUnsafe(wake, undefined);
        return;
      }

      for (const [id, seen] of last) {
        if (now - seen.at < 3_600_000) break;
        last.delete(id);
      }
      const previous = last.get(shell.id);
      if (
        !force &&
        previous &&
        previous.worktree === shell.worktreePath &&
        previous.projectId === shell.projectId &&
        (root === undefined || root === previous.root) &&
        now - previous.at < 3_600_000
      )
        return;
      last.delete(shell.id);
      last.set(shell.id, {
        root,
        worktree: shell.worktreePath,
        projectId: shell.projectId,
        at: now,
      });
      const {
        id,
        projectId,
        title,
        worktreePath,
        deletedAt,
        detectedPicture,
        appearance,
        archivedAt,
        updatedAt,
        activityLastAt,
      } = shell;
      pending.set(id, {
        shell: {
          id,
          projectId,
          title,
          worktreePath,
          deletedAt,
          detectedPicture,
          ...(appearance !== undefined ? { appearance } : {}),
          ...(archivedAt !== undefined ? { archivedAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(activityLastAt !== undefined ? { activityLastAt } : {}),
        },
        root,
        force: force || already?.force === true,
        onDemand: onDemand || already?.onDemand === true,
        urgent,
      });
      if (!already) {
        if (urgent) urgentIds.push(shell.id);
        else backgroundIds.push(shell.id);
        if (urgent || scanInBackground) Queue.offerUnsafe(wake, undefined);
      }
    };
    const scan = Effect.fn("ThreadAppearance.scan")(function* (id: ThreadId) {
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      const { force, onDemand } = job;
      // Revalidate the live shell so a queued bulk job respects a later archive,
      // deletion, worktree move, or hand-picked picture choice.
      const liveThread = yield* projections.getThread(id).pipe(Effect.option);
      const shell: Shell =
        Option.isSome(liveThread) && liveThread.value.id === id ? liveThread.value : job.shell;
      if (shell.deletedAt != null) return;
      if (!force && hasChosenPicture(shell)) return;
      // A queued bulk job is checked again as it runs: the chat may have been archived, gone
      // idle or found its picture since.
      if (
        !force &&
        !onDemand &&
        !isEligibleForBulkScan(shell, yield* Clock.currentTimeMillis, pictureExists)
      )
        return;
      const root =
        shell.worktreePath ??
        job.root ??
        Option.getOrNull(yield* projects.getShell(shell.projectId))?.workspaceRoot;
      if (!root) {
        // Nothing was looked at: the next request for this chat is not held back an hour.
        last.delete(id);
        return;
      }
      if (pending.has(id)) return;
      const seen = last.get(id);
      if (seen) seen.root = root;
      if (force) yield* Cache.invalidate(folderListings, root);
      // A listing remembers the folder it walked. A path that now leads somewhere else, or
      // nowhere, must not be answered from the folder it used to name.
      const real = yield* Effect.promise(() => NodeFSP.realpath(root).catch(() => null));
      let listing = yield* Cache.get(folderListings, root);
      if (real === null || listing.root !== real) {
        yield* Cache.invalidate(folderListings, root);
        listing = yield* Cache.get(folderListings, root);
      }
      const found =
        real === null || listing.root !== real
          ? null
          : yield* Effect.tryPromise(() => detectThreadPicture(root, shell.title, listing));
      const was = shell.detectedPicture;
      if (
        (!found && !was) ||
        (found &&
          was?.assetId.startsWith(revisionPrefix(found.bytes)) &&
          was.color === found.color &&
          resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: was.assetId,
          }))
      )
        return;
      const base = {
        type: "thread.metadata.update" as const,
        commandId: CommandId.make(NodeCrypto.randomUUID()),
        threadId: id,
        expectedWorktreePath: shell.worktreePath,
      };
      if (found)
        yield* publish(found.bytes, found.mimeType, (assetId) =>
          threads.dispatch({
            ...base,
            detectedPicture: { assetId, mimeType: found.mimeType, color: found.color },
          }),
        );
      else yield* threads.dispatch({ ...base, detectedPicture: null });
    });
    const nextQueuedJob = (): { readonly id: ThreadId; readonly urgent: boolean } | undefined => {
      while (urgentIds.length > 0) {
        const id = urgentIds.shift()!;
        if (pending.has(id)) return { id, urgent: true };
      }
      if (!scanInBackground) return undefined;
      while (backgroundIds.length > 0) {
        const id = backgroundIds.shift()!;
        if (pending.has(id)) return { id, urgent: false };
      }
      return undefined;
    };
    yield* Effect.gen(function* () {
      const next = nextQueuedJob();
      if (!next) {
        yield* Queue.take(wake);
        return;
      }
      yield* scan(next.id).pipe(Effect.ignoreCause);
      // Spread bulk scans one at a time, yielding back to the event loop between items.
      if (!next.urgent && urgentIds.length === 0 && backgroundIds.length > 0) {
        yield* Effect.promise(() => NodeTimersPromises.setImmediate());
      }
    }).pipe(Effect.forever, Effect.forkScoped);
    const schedule: ThreadAppearance["Service"]["schedule"] = (rows, projectShells = [], options) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const roots = new Map(projectShells.map((project) => [project.id, project.workspaceRoot]));
        for (const row of rows)
          enqueue(row, row.worktreePath ?? roots.get(row.projectId), now, options);
      });

    const apply = Effect.fn("ThreadAppearance.apply")(function* (input: ThreadAppearanceCommand) {
      const thread = yield* projections.getThread(input.threadId);
      if (thread.deletedAt !== null)
        return yield* new ThreadAppearanceError({ message: "Chat unavailable." });
      if (input.type === "rescan") {
        enqueue(thread, thread.worktreePath ?? undefined, yield* Clock.currentTimeMillis, {
          force: true,
        });
        return;
      }
      const base = {
        type: "thread.metadata.update" as const,
        threadId: input.threadId,
        commandId: input.commandId,
      };
      if (input.type === "background") {
        yield* threads.dispatch({ ...base, appearancePatch: { background: input.background } });
        return;
      }
      const source = input.picture;
      if (!source || (source.kind !== "upload" && source.kind !== "image")) {
        yield* threads.dispatch({ ...base, appearancePatch: { picture: source } });
        return;
      }
      let bytes: Buffer | null;
      if (source.kind === "upload") {
        bytes = Buffer.from(source.base64, "base64");
        if (bytes.length > THREAD_PICTURE_MAX_BYTES || bytes.toString("base64") !== source.base64)
          bytes = null;
      } else {
        if (!(yield* projections.getThreadAttachmentIds(input.threadId)).includes(source.assetId)) {
          return yield* new ThreadAppearanceError({
            message: "Choose an attachment from this chat.",
          });
        }
        const file = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: source.assetId,
        });
        bytes = file
          ? yield* Effect.tryPromise(async () =>
              readThreadPictureFile(
                NodePath.join(
                  await NodeFSP.realpath(config.attachmentsDir),
                  NodePath.basename(file),
                ),
              ),
            )
          : null;
      }
      const mime = bytes && threadPictureMimeType(bytes);
      if (!mime || !bytes || mime === "image/x-icon") {
        return yield* new ThreadAppearanceError({
          message: "Choose a PNG, JPEG, WebP, GIF or SVG image up to 1 MB.",
        });
      }
      yield* publish(bytes, mime, (assetId) =>
        threads.dispatch({
          ...base,
          appearancePatch: { picture: { kind: "image", assetId, mimeType: mime } },
        }),
      );
    });
    const command = (input: ThreadAppearanceCommand) =>
      threads
        .withIntakeReceipt(
          { type: "thread.metadata.update", threadId: input.threadId, commandId: input.commandId },
          (accepted) => (accepted ? Effect.void : apply(input)),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadAppearanceError"
              ? error
              : new ThreadAppearanceError({
                  message: "Could not update the chat picture or background.",
                }),
          ),
        );
    return { schedule, command };
  }),
);

/** Only client shell reads request scans. MCP, links and provider reads never enter here. */
export const scheduleShellPictures = (
  rows: ReadonlyArray<Shell>,
  projects?: ReadonlyArray<OrchestrationProjectShell>,
  options?: ScheduleThreadPicturesOptions,
) =>
  Effect.serviceOption(ThreadAppearance).pipe(
    Effect.flatMap((service) =>
      Option.isSome(service) ? service.value.schedule(rows, projects, options) : Effect.void,
    ),
  );
