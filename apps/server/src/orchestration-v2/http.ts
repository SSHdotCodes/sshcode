import * as AssetAccess from "../assets/AssetAccess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ThreadAppearance from "../assets/ThreadAppearance.ts";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadTranscript,
  THREAD_TRANSCRIPT_EXPORT_ACCEPT,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationProjectShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";
import * as SqlClient from "effect/sql/SqlClient";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { isOwnerSession } from "../auth/ownerAccess.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import { matchesIfNoneMatch, sha256EtagToken } from "../httpConditional.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import { shellDecorationCursor } from "../sessionBoxes/boxNamerCache.ts";
import {
  buildBoundedThreadProjection,
  clampSnapshotUserTurnLimit,
  decodeThreadHistoryCursor,
  decodeThreadMediaCursor,
  InvalidThreadHistoryCursorError,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
} from "./threadHistoryPaging.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  buildActiveShellSnapshot,
  loadShellSnapshotParts,
  idleSubagentOmissionMarkers,
  type IdleSubagentOmission,
} from "./ShellStream.ts";
import { snapshotBytes } from "./snapshotJson.ts";
import { SNAPSHOT_BATCH_SIZE } from "./mapSnapshotRows.ts";
import { boundedSnapshotResponseFields } from "./ThreadStream.ts";
import { projectFullThreadForWire, projectThreadProjectionForWire } from "./WireProjection.ts";

const isThreadTranscriptTooLargeError = Schema.is(
  ThreadManagementService.ThreadTranscriptTooLargeError,
);

const { items: transcriptItems, ...transcriptHeader } = OrchestrationV2ThreadTranscript.fields;
const encodeHeader = Schema.encodeSync(Schema.toCodecJson(Schema.Struct(transcriptHeader)));
const encodeItems = Schema.encodeSync(Schema.toCodecJson(transcriptItems));

// Keep one snapshot, encoding only the next batch when the client is ready.
function* transcriptJson(transcript: OrchestrationV2ThreadTranscript) {
  const header = encodeHeader(transcript);
  yield Buffer.from(`${JSON.stringify(header).slice(0, -1)},"items":[`);
  for (let i = 0; i < transcript.items.length; i += SNAPSHOT_BATCH_SIZE) {
    const rows = encodeItems(transcript.items.slice(i, i + SNAPSHOT_BATCH_SIZE));
    yield Buffer.from((i ? "," : "") + JSON.stringify(rows).slice(1, -1));
  }
  yield Buffer.from("]}");
}

const encodeBoundedThreadSnapshotJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);

const encodeDetail = Schema.encodeUnknownExit(
  Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot),
);

const jsonResponse = (bytes: Uint8Array) =>
  HttpServerResponse.uint8Array(bytes, { contentType: "application/json" });

export const shellSnapshotResponse = (snapshot: OrchestrationV2ShellSnapshot) => {
  if (snapshot.threads.length < 128) return HttpServerResponse.json(snapshot);
  return snapshotBytes(snapshot).pipe(
    Effect.flatMap((bytes) =>
      bytes === undefined ? HttpServerResponse.json(snapshot) : Effect.succeed(jsonResponse(bytes)),
    ),
    Effect.catchDefect(() => HttpServerResponse.json(snapshot)),
  );
};

function isThreadNotFound(error: unknown): boolean {
  return (
    Predicate.hasProperty(error, "cause") &&
    Predicate.hasProperty(error.cause, "_tag") &&
    error.cause._tag === "ProjectionStoreThreadNotFoundError"
  );
}

/**
 * Serves orchestration V2 snapshots over HTTP so clients can load the
 * (potentially large) shell and thread projections off the socket; gzip
 * compressible and cacheable — and then resume the WebSocket subscription via
 * `afterSequence`.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const imageContext =
      yield* Effect.context<Effect.Services<ReturnType<typeof AssetAccess.openingImageSizes>>>();
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;

    const enrichProjectShells = Effect.fn("http.orchestration.enrichProjectShells")(
      (projects: ReadonlyArray<OrchestrationProjectShell>) =>
        Effect.forEach(
          projects,
          (project) =>
            // Use immediately available enrichment only. Awaiting git-backed
            // identity resolution can exceed the client shell-snapshot budget
            // (ProcessRunner allows probes up to one minute). Background workers
            // plus the WS enrichment subscription fill in repositoryIdentity.
            projectEnrichment.getAvailable(project.workspaceRoot).pipe(
              Effect.map((enrichment) => ({
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
              })),
            ),
          { concurrency: 16 },
        ),
    );

    const loadShellSnapshot = Effect.fn("http.orchestration.loadShellSnapshot")(function* (
      omitIdleSubagents: IdleSubagentOmission | undefined,
      itemCountLimit: 1 | undefined,
    ) {
      const decorationCursor = shellDecorationCursor();
      const base = buildActiveShellSnapshot(
        yield* loadShellSnapshotParts({
          sql,
          readThreads: threadManagement.readShellSnapshot({
            location: "active",
            omitIdleSubagents,
            itemCountLimit,
            leaveOutUnreadable: true,
          }),
          listProjects: projectStore.listShells(),
          latestSequence: applicationEvents.latestApplicationSequence,
        }),
      );
      yield* ThreadAppearance.scheduleShellPictures(base.threads, base.projects);
      const projects = yield* enrichProjectShells(base.projects);
      return {
        ...base,
        ...idleSubagentOmissionMarkers(omitIdleSubagents),
        decorationCursor,
        projects,
      };
    });

    const loadThreadSnapshot = Effect.fn("http.orchestration.loadThreadSnapshot")(function* (
      threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
      failureReason:
        | "orchestration_thread_snapshot_failed"
        | "orchestration_thread_bounded_snapshot_failed"
        | "orchestration_thread_history_failed",
    ) {
      return yield* threadManagement.getThreadSnapshot(threadId).pipe(
        Effect.flatMap((snapshot) =>
          projectFullThreadForWire(snapshot.projection).pipe(
            Effect.map((projection) => ({ ...snapshot, projection })),
          ),
        ),
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (isThreadNotFound(error)) {
              return yield* failEnvironmentNotFound("thread_not_found");
            }
            return yield* failEnvironmentInternal(failureReason, error);
          }),
        ),
      );
    });

    const loadThreadSnapshotWindow = Effect.fn("http.orchestration.loadThreadSnapshotWindow")(
      function* (
        threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
        snapshotUserTurnLimit?: number,
      ) {
        return yield* threadManagement
          .getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            forWire: true,
            userTurnLimit: clampSnapshotUserTurnLimit(snapshotUserTurnLimit),
          })
          .pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              projection: projectThreadProjectionForWire(snapshot.projection),
            })),
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal("orchestration_thread_history_failed", error);
              }),
            ),
          );
      },
    );

    return handlers
      .handleRaw(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const omission =
            args.query.omitIdleSubagents === "2"
              ? "all"
              : args.query.omitIdleSubagents === "1"
                ? "provider"
                : undefined;
          return yield* loadShellSnapshot(
            omission,
            args.query.itemCountLimit === "1" ? 1 : undefined,
          ).pipe(
            traceLocalHandlerWork,
            // The projection builds the wire shape from validated records.
            // Its DateTime values serialize as ISO strings. Avoid rewalking
            // every chat through the success codec just to produce identical JSON.
            Effect.flatMap((snapshot) =>
              shellSnapshotResponse(snapshot).pipe(
                Effect.withSpan("http.orchestration.encodeShellSnapshot"),
              ),
            ),
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_snapshot_failed", cause),
            ),
          );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const snapshot = yield* loadThreadSnapshot(
            args.params.threadId,
            "orchestration_thread_snapshot_failed",
          ).pipe(traceLocalHandlerWork);
          const { snapshotSequence, projection } = snapshot;
          if (projection.visibleTurnItems.length >= 128) {
            const bytes = yield* snapshotBytes(projection, "projection", (rows) => {
              const result = encodeDetail({ snapshotSequence, projection: rows });
              return Exit.isSuccess(result) ? result.value : undefined;
            });
            if (bytes !== undefined) return jsonResponse(bytes);
          }
          return { snapshotSequence, projection };
        }),
      )
      .handle(
        "threadTranscript",
        Effect.fn("environment.orchestration.threadTranscript")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          // Match the saveFiles capability. Attaching a chat still has the provider file limit.
          const download =
            args.request.headers.accept === THREAD_TRANSCRIPT_EXPORT_ACCEPT &&
            session.scopes.has(AuthFilesystemReadScope) &&
            session.scopes.has(AuthOrchestrationOperateScope) &&
            isOwnerSession({ ...session, scopes: [...session.scopes] });
          const transcript = yield* threadManagement
            .getThreadTranscript(args.params.threadId, download ? "export" : "attachment")
            .pipe(
              Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
              traceLocalHandlerWork,
              Effect.catch(
                Effect.fnUntraced(function* (error) {
                  if (isThreadTranscriptTooLargeError(error)) {
                    return yield* failEnvironmentInvalidRequest("thread_transcript_too_large");
                  }
                  if (isThreadNotFound(error)) {
                    return yield* failEnvironmentNotFound("thread_not_found");
                  }
                  return yield* failEnvironmentInternal(
                    "orchestration_thread_snapshot_failed",
                    error,
                  );
                }),
              ),
            );
          if (!download) return transcript;
          return HttpServerResponse.stream(
            Stream.fromIterable(transcriptJson(transcript), { chunkSize: 1 }),
            {
              contentType: "application/json",
              headers: { "cache-control": "no-store" },
            },
          );
        }),
      )
      .handle(
        "threadBoundedSnapshot",
        Effect.fn("environment.orchestration.threadBoundedSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const snapshotUserTurnLimit = clampSnapshotUserTurnLimit(
            args.query.snapshotUserTurnLimit === undefined
              ? undefined
              : Number(args.query.snapshotUserTurnLimit),
          );
          const snapshot = yield* loadThreadSnapshotWindow(
            args.params.threadId,
            snapshotUserTurnLimit,
          ).pipe(traceLocalHandlerWork);
          const bounded = buildBoundedThreadProjection({
            projection: snapshot.projection,
            snapshotSequence: snapshot.snapshotSequence,
            policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: snapshotUserTurnLimit },
          });
          // Only a session already able to open these files without a separate path grant.
          const openingImages =
            args.query.imageSizes === "1" &&
            session.scopes.has(AuthFilesystemReadScope) &&
            session.scopes.has(AuthOrchestrationOperateScope)
              ? yield* AssetAccess.openingImageSizes(bounded.projection).pipe(
                  Effect.provide(imageContext),
                )
              : [];
          const payload = {
            snapshotSequence: snapshot.snapshotSequence,
            ...boundedSnapshotResponseFields({
              bounded:
                openingImages.length > 0
                  ? { ...bounded, projection: { ...bounded.projection, openingImages } }
                  : bounded,
              compactTurnItems: args.query.compactTurnItems === "1",
              dedupeBodies: args.query.dedupeBodies === "1",
              compactIds: args.query.compactIds === "1",
            }),
          };
          const json = yield* encodeBoundedThreadSnapshotJson(payload).pipe(
            Effect.catch((cause) => Effect.die(new HttpApiSchemaError({ kind: "Body", cause }))),
          );
          const etag = `W/"tbs-${sha256EtagToken(json)}"`;
          if (matchesIfNoneMatch(args.request.headers["if-none-match"], etag)) {
            return HttpServerResponse.empty({
              status: 304,
              headers: {
                etag,
                "cache-control": "private, no-cache",
                vary: "Accept-Encoding",
              },
            });
          }
          return HttpServerResponse.text(json, {
            contentType: "application/json",
            headers: {
              etag,
              "cache-control": "private, no-cache",
            },
          });
        }),
      )
      .handle(
        "threadMediaPage",
        Effect.fn("environment.orchestration.threadMediaPage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          try {
            decodeThreadMediaCursor(args.query.cursor);
          } catch (cause) {
            if (cause instanceof InvalidThreadHistoryCursorError)
              return yield* failEnvironmentInvalidRequest("invalid_history_cursor");
            return yield* failEnvironmentInternal("orchestration_thread_history_failed", cause);
          }
          return yield* threadManagement
            .getThreadMediaPage(args.params.threadId, args.query.cursor)
            .pipe(
              traceLocalHandlerWork,
              Effect.catch(
                Effect.fnUntraced(function* (cause) {
                  if (isThreadNotFound(cause))
                    return yield* failEnvironmentNotFound("thread_not_found");
                  return yield* failEnvironmentInternal(
                    "orchestration_thread_history_failed",
                    cause,
                  );
                }),
              ),
            );
        }),
      )
      .handle(
        "threadHistoryPage",
        Effect.fn("environment.orchestration.threadHistoryPage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          try {
            decodeThreadHistoryCursor(args.query.cursor);
          } catch (cause) {
            if (cause instanceof InvalidThreadHistoryCursorError)
              return yield* failEnvironmentInvalidRequest("invalid_history_cursor");
            return yield* failEnvironmentInternal("orchestration_thread_history_failed", cause);
          }
          return yield* threadManagement
            .getThreadHistoryPage(
              args.params.threadId,
              args.query.cursor,
              args.query.throughEntryId,
              args.query.around === "2" && args.query.throughEntryId !== undefined
                ? "around"
                : args.query.around === "1" && args.query.throughEntryId !== undefined
                  ? "around-local"
                  : args.query.view === "conversation" && args.query.includeActivityOnMiss === "1"
                    ? "if-target"
                    : args.query.view === "conversation",
            )
            .pipe(
              Effect.map((page) =>
                args.query.compactIds === "1" ? { ...page, idTable: true as const } : page,
              ),
              traceLocalHandlerWork,
              Effect.catch(
                Effect.fnUntraced(function* (cause) {
                  if (isThreadNotFound(cause))
                    return yield* failEnvironmentNotFound("thread_not_found");
                  if (
                    Predicate.hasProperty(cause, "cause") &&
                    Predicate.hasProperty(cause.cause, "_tag") &&
                    cause.cause._tag === "ProjectionStoreHistoryTargetNotFoundError"
                  )
                    return yield* failEnvironmentNotFound("history_target_not_found");
                  return yield* failEnvironmentInternal(
                    "orchestration_thread_history_failed",
                    cause,
                  );
                }),
              ),
            );
        }),
      );
  }),
).pipe(Layer.provide(WorkspacePaths.layer));
