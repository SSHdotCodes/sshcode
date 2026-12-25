import {
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type Project,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  RelayApi,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import { isKnownBotThread } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  COMPLETION_ALERT_SETTLE_MS,
  projectThreadAwarenessV2,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import {
  normalizeRelayIssuer,
  RELAY_ACTIVITY_PUBLISH_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  LIVE_AGENT_ACTIVITY_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import {
  getOrCreateEnvironmentKeyPairFromSecretStore,
  isDamagedEnvironmentKeyPair,
} from "../cloud/environmentKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";

/** The relay answered but declined an activity update; the worker retries it later. */
class AgentActivityDeclinedError extends Data.TaggedError("AgentActivityDeclinedError")<{
  readonly message: string;
}> {}

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    /** Publishes the active threads now. Call after this process links or enables publishing. */
    readonly requestCatchUp: () => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

// The filter takes loosely typed events; a turn-item payload carries both fields.
function isTurnItemPayload(
  payload: unknown,
): payload is Pick<OrchestrationV2TurnItem, "type" | "status"> {
  return (
    typeof payload === "object" && payload !== null && "type" in payload && "status" in payload
  );
}

export const AGENT_AWARENESS_EVENT_TYPES: ReadonlyArray<OrchestrationV2DomainEvent["type"]> = [
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.metadata-updated",
  "thread.pull-request-link-updated",
  "thread.pull-request-synced",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "run.created",
  "run.updated",
  "runtime-request.updated",
  "subagent.updated",
  "provider-thread.updated",
  "turn-item.updated",
];

export function shouldPublishAgentAwarenessEvent(
  event: Pick<OrchestrationV2DomainEvent, "type" | "cleanup"> & { readonly payload?: unknown },
): boolean {
  // A queued message taking an agent's next-turn pick is not activity. Publishing it would
  // relabel the current run or re-alert a finished chat with the new model.
  if (
    event.type === "run.updated" &&
    event.cleanup === true &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "status" in event.payload &&
    event.payload.status === "queued"
  )
    return false;
  if (
    event.type === "thread.created" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "historyOrigin" in event.payload &&
    event.payload.historyOrigin === "v1_import"
  ) {
    return false;
  }
  // A later child run changes its parent's display, not the parent's
  // completion. Publishing that cycle could send a second Done push.
  if (
    (event.type === "subagent.updated" || event.type === "turn-item.updated") &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "childActivity" in event.payload &&
    event.payload.childActivity !== undefined
  )
    return false;
  // projectThreadAwarenessV2 reads thread metadata, run status, pending requests,
  // and pending background work (a finished subagent, a cleared roster, or an
  // ended background item can release a held completion). Message bodies and
  // tool progress cannot change the published activity.
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      // A next-turn pick changes the model title in the relay identity. Publishing
      // it now could re-alert a completed chat or relabel the current run.
      return !(
        typeof event.payload === "object" &&
        event.payload !== null &&
        "agentSelectionAfterRunId" in event.payload &&
        event.payload.agentSelectionAfterRunId !== undefined
      );
    case "thread.settled":
    case "thread.unsettled":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
    case "turn-item.updated":
      return (
        isTurnItemPayload(event.payload) &&
        (event.payload.type === "secret_request" ||
          turnItemUpdateCanEndBackgroundWork(event.payload))
      );
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

const WORKING_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * `shouldPublishAgentAwarenessEvent` without the tool calls that end while their own run is still
 * at work. The chat is working whatever ends then, and the run's own end comes after them. Every
 * busy agent ends one every second or so, and each made its reader read the chat's whole row.
 *
 * For one subscription, as it remembers the runs it saw start: a run it did not see is not left
 * out, so nothing is lost after a gap in the events.
 */
export function makeAgentAwarenessEventFilter() {
  const working = new Set<RunId>();
  return (event: OrchestrationV2DomainEvent): boolean => {
    if (event.type === "run.created" || event.type === "run.updated") {
      if (WORKING_RUN_STATUSES.has(event.payload.status)) working.add(event.payload.id);
      else working.delete(event.payload.id);
    }
    if (!shouldPublishAgentAwarenessEvent(event)) return false;
    return !(
      event.type === "turn-item.updated" &&
      event.payload.type !== "secret_request" &&
      event.payload.runId !== null &&
      working.has(event.payload.runId)
    );
  };
}

export const makeAgentAwarenessPublishWorker = Effect.fnUntraced(function* <R>(
  publish: (threadId: ThreadId) => Effect.Effect<void, never, R>,
) {
  const queued = new Set<ThreadId>();
  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(Effect.andThen(publish(threadId))),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      // Removing the ID when processing starts allows one new queue entry
      // for updates received while the current snapshot is being published.
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);
  return { enqueue, drain: worker.drain };
});

function agentAwarenessPublishIdentity(state: RelayAgentActivityState | null): string {
  if (state === null) {
    return "null";
  }
  const { updatedAt: _updatedAt, ...meaningfulState } = state;
  return JSON.stringify(meaningfulState);
}

function resolveAgentActivityPublishingStartupState(input: {
  readonly relayConfigured: boolean;
  readonly publishEnabled: boolean;
}): "waiting-for-link" | "disabled" | "enabled" {
  if (!input.relayConfigured) {
    return "waiting-for-link";
  }
  return input.publishEnabled ? "enabled" : "disabled";
}

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
// The slow ones outlast an internet outage: nothing else would tell the phone that a chat which
// finished during it is done.
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [
  1_000, 2_000, 4_000, 8_000, 16_000, 120_000, 240_000, 480_000,
] as const;

function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, ...shown } = state;
  const rest = { ...shown, threadTitle: sanitizeDiagnosticText(shown.threadTitle) };
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  return detail ? { ...rest, detail } : rest;
}

function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}

function deliveryStats(
  deliveries: ReadonlyArray<{
    readonly ok: boolean;
    readonly queued?: boolean | undefined;
    readonly kind: string;
    readonly apnsStatus?: number | null;
    readonly apnsReason?: string | null;
  }>,
) {
  let queued = 0;
  let successful = 0;
  let failed = 0;
  const failedReasons: string[] = [];
  const kinds = new Set<string>();

  for (const delivery of deliveries) {
    kinds.add(delivery.kind);
    if (delivery.queued) {
      queued += 1;
      continue;
    }
    if (delivery.ok) {
      successful += 1;
      continue;
    }
    failed += 1;
    failedReasons.push(`${delivery.apnsStatus ?? "transport"}:${delivery.apnsReason ?? "unknown"}`);
  }

  return {
    total: deliveries.length,
    queued,
    successful,
    failed,
    kinds: [...kinds],
    failedReasons,
  };
}

function signRelayAgentActivityPublishProof(input: {
  readonly privateKey: string;
  readonly payload: RelayAgentActivityPublishProofPayload;
}) {
  return signRelayJwt({
    privateKey: input.privateKey,
    typ: RELAY_ACTIVITY_PUBLISH_TYP,
    payload: input.payload,
  });
}

const makePublishProof = Effect.fn("makePublishProof")(function* (input: {
  readonly privateKey: string;
  readonly relayIssuer: string;
  readonly environmentId: string;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    environmentId: input.environmentId as RelayAgentActivityPublishProofPayload["environmentId"],
    threadId: input.threadId,
    state: input.state,
  } satisfies RelayAgentActivityPublishProofPayload;
  return yield* signRelayAgentActivityPublishProof({ privateKey: input.privateKey, payload });
});

// Compact, log-safe view of the fields the awareness phase ladder reads.
function describeThreadShellForAwareness(
  thread: Option.Option<OrchestrationV2ThreadShell>,
): Record<string, unknown> {
  if (Option.isNone(thread)) {
    return { found: false };
  }
  const shell = thread.value;
  return {
    found: true,
    status: shell.status,
    activityRunStatus: shell.activityRunStatus ?? null,
    activeRunId: shell.activeRunId ?? null,
    latestRunId: shell.latestRunId ?? null,
    pendingRuntimeRequestKind: shell.pendingRuntimeRequest?.kind ?? null,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
  };
}

function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly thread: Option.Option<OrchestrationV2ThreadShell>;
  readonly project: Option.Option<Project>;
}): {
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState | null;
  readonly reason: "snapshot" | "thread-not-found" | "project-not-found";
} {
  if (Option.isNone(input.thread)) {
    return {
      projectId: null,
      state: null,
      reason: "thread-not-found",
    };
  }
  if (Option.isNone(input.project)) {
    return {
      projectId: input.thread.value.projectId,
      state: null,
      reason: "project-not-found",
    };
  }
  return {
    projectId: input.thread.value.projectId,
    state: sanitizeRelayAgentActivityState(
      projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project: input.project.value,
        thread: input.thread.value,
      }),
    ),
    reason: "snapshot",
  };
}

/** What a phone would be alerted about in this chat, or null while there is nothing to say. */
function alertingState(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): string | null {
  switch (projectThreadAwarenessV2({ environmentId, project: { title: "" }, thread })?.phase) {
    case "waiting_for_input":
    case "waiting_for_approval":
      return `request:${thread.pendingRuntimeRequest?.id}`;
    case "completed":
    case "failed":
      return `run:${thread.latestRunId}`;
    default:
      return null;
  }
}

function terminalWorkSinceStart(thread: OrchestrationV2ThreadShell, startedAt: number): boolean {
  return (
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) > startedAt
  );
}

export function resolveAgentAwarenessRelayActiveThreadIds(input: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
}): ReadonlyArray<ThreadId> {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  return input.threads
    .filter((thread) => {
      if (isKnownBotThread(thread.id)) {
        return false;
      }
      const project = projectById.get(thread.projectId);
      if (!project) {
        return false;
      }
      const state = projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project,
        thread,
      });
      return (
        state !== null &&
        (state.phase !== "completed" && state.phase !== "failed"
          ? true
          : terminalWorkSinceStart(thread, input.startedAt))
      );
    })
    .map((thread) => thread.id);
}

/**
 * How often a chat still at work is told again. The relay drops a working row it has not heard of
 * for two hours, as its computer may be gone, and a long turn changes nothing worth sending.
 */
const WORKING_ROW_REPEAT_MS = 60 * 60_000;

/** How long the relay keeps a finished chat among the working ones. */
const FINISHED_ROW_SHOWN_MS = 15 * 60_000;

/** The relay rings for an end under two minutes old by its own clock, so this leaves some room. */
const END_STILL_RINGS_MS = 60_000;

/** An end that could not be sent for longer, as while the computer slept, comes without a ring. */
const END_STILL_NEWS_MS = 60 * 60_000;

const LiveThreadIdsJson = Schema.fromJsonString(Schema.Array(ThreadId));
const encodeLiveThreadIds = Schema.encodeSync(LiveThreadIdsJson);
const decodeLiveThreadIdsJson = Schema.decodeUnknownOption(LiveThreadIdsJson);
const decodeLiveThreadIds = (bytes: Uint8Array): ReadonlyArray<ThreadId> =>
  Option.getOrElse(decodeLiveThreadIdsJson(new TextDecoder().decode(bytes)), () => []);

/** Longest relay secrets stay cached while their backing `.bin` file stats are unchanged. */
export const RELAY_SECRET_CACHE_MAX_AGE_MS = 5 * 60_000;

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const crypto = yield* Crypto.Crypto;
  const scope = yield* Effect.scope;
  // A damaged key file is never replaced: T3 Connect knows this computer by the key in it. The
  // server starts all the same, and what needs the key asks for it again.
  const readKeyPair = getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
  let cloudLinkKeyPair = yield* readKeyPair.pipe(
    Effect.catch((cause) =>
      Effect.logError(
        isDamagedEnvironmentKeyPair(cause)
          ? "T3 Connect is off: this computer's signing key is damaged. Put cloud-link-ed25519-key-pair.bin back from a backup, or delete it and link this computer again."
          : "This computer's signing key for T3 Connect could not be read. It is read again when T3 Connect needs it.",
        { cause },
      ).pipe(Effect.as(undefined)),
    ),
  );
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const activeSnapshotPublishedRef = yield* Ref.make(false);
  // Holds at most one pending wake, so a burst of requests costs one retry.
  const catchUpRequests = yield* Queue.dropping<void>(1);
  // The chats the phone shows as working or waiting. A server that starts takes them over, or the
  // phone would go on showing one that ended while no server could say so.
  const liveOnPhone = new Set<ThreadId>(
    yield* secrets.get(LIVE_AGENT_ACTIVITY_SECRET).pipe(
      Effect.map(Option.match({ onNone: () => [], onSome: decodeLiveThreadIds })),
      Effect.orElseSucceed(() => []),
    ),
  );
  const rememberLiveOnPhone = (threadId: ThreadId, live: boolean) =>
    Effect.suspend(() => {
      if (liveOnPhone.has(threadId) === live) return Effect.void;
      if (live) liveOnPhone.add(threadId);
      else liveOnPhone.delete(threadId);
      return secrets
        .set(
          LIVE_AGENT_ACTIVITY_SECRET,
          new TextEncoder().encode(encodeLiveThreadIds([...liveOnPhone])),
        )
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not remember which chats the phone shows", { cause }),
          ),
        );
    });
  const publishedStateByThreadRef = yield* Ref.make(
    new Map<ThreadId, string>([...liveOnPhone].map((id) => [id, "by an earlier server"])),
  );

  const statSecretFile = (name: string): Effect.Effect<string | null> => {
    const dir = secrets.directory;
    if (dir === undefined || Option.isNone(fileSystemOption) || Option.isNone(pathOption)) {
      return Effect.succeed(null);
    }
    const filePath = pathOption.value.join(dir, `${name}.bin`);
    return fileSystemOption.value.stat(filePath).pipe(
      Effect.map(
        ({ dev, ino, size, mtime }) =>
          `E:${[dev, Option.getOrNull(ino), size, Option.getOrNull(mtime)?.getTime()].join(":")}`,
      ),
      Effect.catch((error) =>
        error instanceof PlatformError.PlatformError && error.reason._tag === "NotFound"
          ? Effect.succeed("M")
          : Effect.succeed(null),
      ),
    );
  };

  const cachedSecretStrings = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly readAt: number;
      readonly value: string | null;
    }
  >();

  const readSecretString = (name: string) =>
    Effect.gen(function* () {
      // Stat before reading so a concurrent write shows up on the next check.
      const fingerprint = yield* statSecretFile(name);
      const now = yield* Clock.currentTimeMillis;
      const cached = fingerprint === null ? undefined : cachedSecretStrings.get(name);
      if (
        cached !== undefined &&
        cached.fingerprint === fingerprint &&
        now - cached.readAt < RELAY_SECRET_CACHE_MAX_AGE_MS
      ) {
        return cached.value;
      }
      const bytes = yield* secrets.get(name);
      const value = Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null;
      if (fingerprint !== null) {
        cachedSecretStrings.set(name, { fingerprint, readAt: now, value });
      } else {
        cachedSecretStrings.delete(name);
      }
      return value;
    });

  const readRelayConfig = Effect.gen(function* () {
    const [url, issuer, environmentCredential] = yield* Effect.all([
      readSecretString(RELAY_URL_SECRET),
      readSecretString(RELAY_ISSUER_SECRET),
      readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]);
    return url && environmentCredential
      ? { url, issuer: issuer ?? url, environmentCredential }
      : null;
  });

  const readPublishAgentActivityEnabled = readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET).pipe(
    Effect.map(isAgentActivityPublishingEnabledValue),
  );

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.make(RelayApi, {
      baseUrl: relayConfig.url,
      transformClient: relayEnvironmentClient(relayConfig.environmentCredential),
    }).pipe(Effect.provide(FetchHttpClient.layer));

  let cachedRelayClient: Effect.Success<ReturnType<typeof makeRelayClient>> | undefined;
  let publishedRelayConfig: NonNullable<Effect.Success<typeof readRelayConfig>> | undefined;

  // What each muted chat last had to say, so unmuting it does not send that late.
  const keptQuiet = new Map<ThreadId, string>();

  // When each finished chat finished, as first seen here. The relay rings the phone for an end
  // under two minutes old, and renaming or unarchiving a chat moves its `updatedAt`.
  const finishes = new Map<
    ThreadId,
    {
      readonly runId: string | null;
      readonly phase: string;
      readonly at: string;
      readonly told: boolean;
    }
  >();
  const datedByFinish = (
    thread: OrchestrationV2ThreadShell,
    state: RelayAgentActivityState,
  ): RelayAgentActivityState => {
    if (state.phase !== "completed" && state.phase !== "failed") {
      finishes.delete(thread.id);
      return state;
    }
    const known = finishes.get(thread.id);
    if (known?.runId === thread.latestRunId && known.phase === state.phase) {
      return { ...state, updatedAt: known.at };
    }
    finishes.set(thread.id, {
      runId: thread.latestRunId,
      phase: state.phase,
      at: state.updatedAt,
      told: false,
    });
    return state;
  };

  // Deadlines for publishes that need confirmation (tombstones and
  // completions). The confirming publish is re-enqueued through
  // the same drainable worker as every other publish, so a confirmed
  // tombstone can never race an in-flight live update; a recovered state
  // clears the deadline. Assigned after the worker exists.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  let schedulePublishConfirm: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const publishRetries = new Map<
    ThreadId,
    { readonly attempts: number; timer: Fiber.Fiber<void> | undefined }
  >();
  const cancelPublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    publishRetries.delete(threadId);
    if (retry?.timer !== undefined) yield* Fiber.interrupt(retry.timer);
  });
  const cancelPublishRetries = Effect.suspend(() =>
    Effect.forEach([...publishRetries.keys()], cancelPublishRetry, { discard: true }),
  );
  let schedulePublishRetry: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // Chats whose retries ran out: what they have to say is still unsaid.
  const chatsGivenUp = () =>
    [...publishRetries]
      .filter(
        ([, retry]) =>
          retry.timer === undefined &&
          retry.attempts === RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS.length,
      )
      .map(([threadId]) => threadId);
  // Chats that were in another state since the relay last took one, which it was not told. Back in
  // the state it knows, such a chat may have done a whole turn or asked something else meanwhile.
  const movedOnUntold = new Set<ThreadId>();
  // Chats the relay took the last row off. A snoozed or archived chat that goes on working has an
  // event for each step of its agents, and every publish makes the relay write to all phones.
  const clearedRows = new Set<ThreadId>();
  let relayAnswers = true;
  let publishChatsGivenUp: Effect.Effect<void> = Effect.void;
  const workingRowsSentAt = new Map<ThreadId, number>();
  const workingRowIsDue = (threadId: ThreadId, now: number) =>
    now - (workingRowsSentAt.get(threadId) ?? now) >= WORKING_ROW_REPEAT_MS;
  // When each snoozed chat wakes, which no event says. One that waits for an answer has none after.
  const snoozedUntil = new Map<ThreadId, number>();
  const resetPublishedConnection = Effect.gen(function* () {
    workingRowsSentAt.clear();
    publishedRelayConfig = undefined;
    cachedRelayClient = undefined;
    publishConfirmDeadlines.clear();
    movedOnUntold.clear();
    clearedRows.clear();
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  const publishThreadUnsafe = Effect.fn("publishThreadUnsafe")(function* (threadId: ThreadId) {
    const publishAgentActivity = yield* readPublishAgentActivityEnabled;
    if (!publishAgentActivity) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; publication disabled", {
        threadId,
      });
      return;
    }
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; relay link credentials unavailable", {
        threadId,
      });
      return;
    }
    if (
      publishedRelayConfig !== undefined &&
      (publishedRelayConfig.url !== relayConfig.url ||
        publishedRelayConfig.issuer !== relayConfig.issuer ||
        publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential)
    ) {
      yield* resetPublishedConnection;
    }
    publishedRelayConfig = relayConfig;
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    // Only the relay interaction (signing the proof and the call) is exported;
    // the reads that decide what to publish are the user's local work.
    const publishState = (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly reason: string;
    }) =>
      Effect.gen(function* () {
        if (cachedRelayClient === undefined) {
          cachedRelayClient = yield* makeRelayClient(relayConfig);
        }
        const relayClient = cachedRelayClient;
        cloudLinkKeyPair ??= yield* readKeyPair;
        const proof = yield* makePublishProof({
          privateKey: cloudLinkKeyPair.privateKey,
          relayIssuer: relayConfig.issuer,
          environmentId,
          threadId,
          state: input.state,
          jti: yield* crypto.randomUUIDv4(),
        });

        yield* Effect.logInfo("publishing agent activity for thread", {
          environmentId,
          threadId,
          projectId: input.projectId,
          statePhase: input.state?.phase ?? null,
          hasState: input.state !== null,
          reason: input.reason,
        });

        const response = yield* relayClient.server
          .publishAgentActivity({
            params: {
              environmentId,
              threadId,
            },
            payload: {
              state: input.state,
              proof,
            },
          })
          .pipe(Effect.timeout("10 seconds"));

        if (!response.ok) {
          return yield* new AgentActivityDeclinedError({
            message: "The relay did not accept the agent activity update.",
          });
        }
        yield* Effect.logInfo("agent activity publish completed", {
          environmentId,
          threadId,
          ok: response.ok,
          deliveries: deliveryStats(response.deliveries),
        });
      }).pipe(Effect.withSpan("relay.agent_activity.publish"), withRelayClientTracing);

    // Per-thread shell read: this publish runs for every activity-relevant
    // domain event, so materializing the full shell here would make the cost
    // of one thread's activity proportional to how many threads exist.
    const threadShell = yield* threads.getThreadShell(threadId);
    // A bot's own chat wakes on its own all day; it reaches the phone through
    // Message first (BotService), not Live Activities — also while Bots are off.
    const botChat = isKnownBotThread(threadId);
    if (
      (threadShell?.lineage.relationshipToParent === "subagent" || botChat) &&
      !(yield* Ref.get(publishedStateByThreadRef)).has(threadId)
    ) {
      // Subagents never project activity, so the relay holds no row to clear.
      // Their events would otherwise publish a tombstone each, and every
      // publish re-delivers the user's aggregate. Checked before the archive
      // filter so archiving one stays quiet too.
      return;
    }
    // A muted chat has no row, as the relay turns every state it is given into alerts.
    const muted = threadShell?.notificationsMuted === true;
    if (threadShell === null) {
      keptQuiet.delete(threadId);
      finishes.delete(threadId);
    } else if (muted || keptQuiet.has(threadId)) {
      const state = alertingState(environmentId, threadShell);
      if (muted) {
        if (state === null) keptQuiet.delete(threadId);
        else keptQuiet.set(threadId, state);
        // Its row was cleared when it was muted. The relay may also hold one it did not confirm.
        const published = yield* Ref.get(publishedStateByThreadRef);
        if (!published.has(threadId) && !movedOnUntold.has(threadId)) return;
      } else {
        if (keptQuiet.get(threadId) === state) {
          publishConfirmDeadlines.delete(threadId);
          return;
        }
        keptQuiet.delete(threadId);
      }
    }
    // A snoozed chat keeps working but stays quiet on the phone until it wakes:
    // its row clears now and comes back at the wake time.
    const snoozed =
      threadShell?.snoozedUntil != null &&
      DateTime.isGreaterThan(threadShell.snoozedUntil, yield* DateTime.now);
    if (snoozed) snoozedUntil.set(threadId, threadShell.snoozedUntil.epochMilliseconds);
    else snoozedUntil.delete(threadId);
    const thread =
      threadShell === null || threadShell.archivedAt !== null || botChat || muted
        ? Option.none<OrchestrationV2ThreadShell>()
        : Option.some(threadShell);
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    const { state: projected, ...found } = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      threadId,
      thread,
      project,
    });
    // Also while snoozed, so waking the chat later does not ring for an end that is long past.
    const dated =
      projected === null || Option.isNone(thread)
        ? projected
        : datedByFinish(thread.value, projected);
    const snapshot = { ...found, state: snoozed ? null : dated };
    const publishIdentity = agentAwarenessPublishIdentity(snapshot.state);
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    if (
      (snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed") &&
      !publishedStateByThread.has(threadId)
    ) {
      // Startup has no publish history. Only work from this server process may
      // produce an initial terminal alert; historical threads remain quiet.
      if (Option.isNone(thread) || !terminalWorkSinceStart(thread.value, startedAt)) return;
    }
    const now = yield* DateTime.now;
    const repeats = workingRowIsDue(threadId, now.epochMilliseconds);
    const relayKnows =
      snapshot.state === null
        ? clearedRows.has(threadId)
        : publishedStateByThread.get(threadId) === publishIdentity;
    if (relayKnows && !repeats && !movedOnUntold.has(threadId)) {
      // The projection is back at (or never left) the last published state, so
      // any pending deferred confirmation is moot. Leaving the deadline in
      // place would let a much later transient null find it already expired
      // and publish a tombstone immediately, skipping the deferral window.
      publishConfirmDeadlines.delete(threadId);
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return;
    }

    // Two projections need confirmation before publishing, because both can
    // appear transiently while the projector is mid-write and publishing them
    // immediately is destructive or noisy:
    // - null (tombstone) while the previous published state was live: deletes
    //   the thread from every armed card mid-conversation.
    // - completed: the work a settled run waits on can end a moment before it
    //   wakes the agent. A background command's or subagent's result clears
    //   the hold, and the run it starts lands a few hundred milliseconds
    //   later. Sessions also boot at "ready", which projects as completed for
    //   an instant. Either would send a Done push for a chat still working.
    // Defer, schedule a re-publish through the ordinary worker queue, and
    // only publish if the projection still holds when it drains.
    const requiresConfirmation = snapshot.state === null || snapshot.state.phase === "completed";
    if (requiresConfirmation) {
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const deadline = publishConfirmDeadlines.get(threadId);
      if (deadline === undefined) {
        publishConfirmDeadlines.set(threadId, nowMs + COMPLETION_ALERT_SETTLE_MS);
        yield* Effect.logInfo("agent activity publish deferred pending confirmation", {
          environmentId,
          threadId,
          reason: snapshot.reason,
          statePhase: snapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
        yield* schedulePublishConfirm(threadId);
        return;
      }
      if (nowMs < deadline) {
        return;
      }
      yield* Effect.logInfo("agent activity deferred publish confirmed", {
        environmentId,
        threadId,
        reason: snapshot.reason,
        statePhase: snapshot.state?.phase ?? null,
        shell: describeThreadShellForAwareness(thread),
      });
    } else {
      publishConfirmDeadlines.delete(threadId);
    }

    if (snapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (snapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: snapshot.projectId,
      });
    }

    const working = snapshot.state?.phase === "running" || snapshot.state?.phase === "starting";
    // New activity ends the retries, but not what they were for.
    const failedBefore = publishRetries.has(threadId) || movedOnUntold.has(threadId);
    if (publishedStateByThread.get(threadId) !== publishIdentity) movedOnUntold.add(threadId);
    // The relay counts from the time given here. A working chat's last event may be hours old,
    // and an end that could not be sent for a few minutes is still news to the phone.
    const wentOn =
      snapshot.state !== null &&
      now.epochMilliseconds - DateTime.makeUnsafe(snapshot.state.updatedAt).epochMilliseconds >=
        WORKING_ROW_REPEAT_MS;
    const finish =
      snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed"
        ? finishes.get(threadId)
        : undefined;
    const finishAgeMs =
      finish === undefined || finish.told || !failedBefore
        ? 0
        : now.epochMilliseconds - DateTime.makeUnsafe(finish.at).epochMilliseconds;
    const sentLate = finishAgeMs > END_STILL_RINGS_MS && finishAgeMs < END_STILL_NEWS_MS;
    const live =
      snapshot.state !== null &&
      snapshot.state.phase !== "completed" &&
      snapshot.state.phase !== "failed";
    if (live) yield* rememberLiveOnPhone(threadId, true);
    yield* publishState({
      projectId: snapshot.projectId,
      state:
        snapshot.state !== null && ((working && (repeats || wentOn)) || sentLate)
          ? { ...snapshot.state, updatedAt: DateTime.formatIso(now) }
          : snapshot.state,
      reason: snapshot.reason,
    });
    movedOnUntold.delete(threadId);
    if (snapshot.state === null) clearedRows.add(threadId);
    else clearedRows.delete(threadId);
    if (!relayAnswers) {
      relayAnswers = true;
      yield* publishChatsGivenUp;
    }
    if (finish !== undefined) finishes.set(threadId, { ...finish, told: true });
    if (working) workingRowsSentAt.set(threadId, now.epochMilliseconds);
    else workingRowsSentAt.delete(threadId);
    if (!live) yield* rememberLiveOnPhone(threadId, false);
    publishConfirmDeadlines.delete(threadId);
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) => {
      const nextPublishedStates = new Map(publishedStates);
      if (snapshot.state === null) {
        nextPublishedStates.delete(threadId);
      } else {
        nextPublishedStates.set(threadId, publishIdentity);
      }
      return nextPublishedStates;
    });
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    yield* publishThreadUnsafe(threadId).pipe(
      Effect.tap(() => cancelPublishRetry(threadId)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        relayAnswers = false;
        return Effect.logWarning("agent activity publish failed", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(schedulePublishRetry(threadId)));
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread"),
    );
  });

  const worker = yield* makeAgentAwarenessPublishWorker(processThreadPublish);
  publishChatsGivenUp = Effect.suspend(() =>
    Effect.forEach(chatsGivenUp(), worker.enqueue, { discard: true }),
  );
  const enqueueThreadPublish = (threadId: ThreadId) =>
    cancelPublishRetry(threadId).pipe(Effect.andThen(worker.enqueue(threadId)));
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    enqueueThreadPublish(threadId).pipe(Effect.andThen(worker.drain));

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const delayMs = RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts];
    if (delayMs === undefined) {
      // Keep the exhausted budget until fresh activity or a successful publish
      // clears it; an old confirmation timer must not start another retry series.
      yield* Effect.logWarning("agent activity publish retry budget exhausted", { threadId });
      return;
    }
    const retry = {
      attempts: attempts + 1,
      timer: undefined as Fiber.Fiber<void> | undefined,
    };
    publishRetries.set(threadId, retry);
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (publishRetries.get(threadId) !== retry) return Effect.void;
          retry.timer = undefined;
          return worker.enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (publishRetries.get(threadId) !== retry) {
      yield* Fiber.interrupt(timer);
    } else {
      retry.timer = timer;
    }
  });

  // Publishes the active threads once. Returns why it did not, so the retry
  // knows whether it is waiting on a link or on the publish setting.
  const publishActiveThreadsUnsafe = Effect.gen(function* () {
    // One secret read settles the common never-linked case; the full link
    // config is read only once publishing is on.
    const relayUrl = yield* readSecretString(RELAY_URL_SECRET).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!relayUrl) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const publishAgentActivity = yield* readPublishAgentActivityEnabled.pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!publishAgentActivity) {
      yield* Effect.logDebug("agent activity snapshot skipped; publication disabled");
      return "disabled" as const;
    }
    const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
    if (!relayConfig) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const [projectSnapshot, shellSnapshot] = yield* Effect.all([
      projects.snapshot,
      // projectThreadAwarenessV2 ignores subagent chats, including running ones.
      threads.getShellSnapshot({ location: "active", excludeSubagents: true }),
    ]);
    const activeThreadIds = new Set([
      ...resolveAgentAwarenessRelayActiveThreadIds({
        environmentId,
        // The server may have run for days before it was linked or publishing was turned on.
        startedAt: Math.max(startedAt, (yield* Clock.currentTimeMillis) - FINISHED_ROW_SHOWN_MS),
        projects: projectSnapshot.projects,
        threads: shellSnapshot.threads,
      }),
      ...liveOnPhone,
    ]);
    if (activeThreadIds.size === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: activeThreadIds.size,
    });
    yield* Effect.forEach(activeThreadIds, enqueueThreadPublish, { discard: true });
    yield* worker.drain;
    return "published" as const;
  });

  // Publishes the catch-up snapshot of active threads once the environment is
  // linked and publishing is enabled. Many environments never link, so while
  // unlinked the retry backs off from 5 s to 60 s. Only this process writes
  // the link, and it calls `requestCatchUp`, which ends the wait early. A
  // linked environment keeps the 5 s retry, because `sshcode connect publish` can
  // turn publishing on from another process.
  const publishActiveThreadsOnceWhenConfigured = (logEnabledWhenReady: boolean) =>
    Effect.gen(function* () {
      let unlinkedRetryDelayMs = 5_000;
      while (!(yield* Ref.get(activeSnapshotPublishedRef))) {
        const result = yield* publishActiveThreadsUnsafe.pipe(
          Effect.orElseSucceed(() => "failed" as const),
        );
        if (result === "published") {
          yield* Ref.set(activeSnapshotPublishedRef, true);
          if (logEnabledWhenReady) {
            const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
            yield* Effect.logInfo("agent activity publishing enabled after link reconciliation", {
              relayUrl: relayConfig?.url,
            });
          }
          return;
        }
        const retryDelayMs = result === "unlinked" ? unlinkedRetryDelayMs : 5_000;
        yield* Effect.race(Effect.sleep(retryDelayMs), Queue.take(catchUpRequests));
        if (result === "unlinked") {
          unlinkedRetryDelayMs = Math.min(unlinkedRetryDelayMs * 2, 60_000);
        }
      }
    });

  schedulePublishConfirm = (threadId) =>
    Effect.forkIn(
      Effect.sleep(COMPLETION_ALERT_SETTLE_MS).pipe(
        Effect.andThen(worker.enqueue(threadId)),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);

  const start: AgentAwarenessRelay["Service"]["start"] = Effect.fn("AgentAwarenessRelay.start")(
    function* () {
      const [relayConfig, publishEnabled] = yield* Effect.all([
        readRelayConfig.pipe(Effect.orElseSucceed(() => null)),
        readPublishAgentActivityEnabled.pipe(Effect.orElseSucceed(() => false)),
      ]);
      const startupState = resolveAgentActivityPublishingStartupState({
        relayConfigured: relayConfig !== null,
        publishEnabled,
      });
      switch (startupState) {
        case "waiting-for-link":
          yield* Effect.logInfo(
            "agent activity publishing standby; waiting for T3 Connect link reconciliation",
          );
          break;
        case "disabled":
          yield* Effect.logInfo("agent activity publishing disabled by T3 Connect configuration");
          break;
        case "enabled":
          yield* Effect.logInfo("agent activity publishing enabled", {
            relayUrl: relayConfig?.url,
          });
          break;
      }
      yield* forkParked(
        Effect.sleep("1 second").pipe(
          Effect.andThen(publishActiveThreadsOnceWhenConfigured(startupState !== "enabled")),
          // A new link starts without rows, and a chat at work or waiting for an answer may
          // have no event for hours that would publish it there.
          Effect.andThen(
            Queue.take(catchUpRequests).pipe(
              Effect.andThen(Ref.set(activeSnapshotPublishedRef, false)),
              Effect.andThen(publishActiveThreadsOnceWhenConfigured(true)),
              Effect.forever,
            ),
          ),
        ),
      );
      yield* forkParked(
        Effect.sleep("1 minute").pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) => {
            const awake = [...snoozedUntil].filter(([, until]) => until <= now).map(([id]) => id);
            for (const threadId of awake) snoozedUntil.delete(threadId);
            const due = [...workingRowsSentAt.keys()].filter(
              (id) => workingRowIsDue(id, now) && !publishRetries.has(id),
            );
            return Effect.forEach([...awake, ...due], worker.enqueue, { discard: true });
          }),
          Effect.forever,
        ),
      );
      // After a longer outage one chat finds out that the relay answers again, for all of them.
      yield* forkParked(
        Effect.sleep("5 minutes").pipe(
          Effect.andThen(
            Effect.suspend(() =>
              Effect.forEach(chatsGivenUp().slice(0, 1), worker.enqueue, { discard: true }),
            ),
          ),
          Effect.forever,
        ),
      );
      const awarenessEvents = Stream.suspend(() => {
        const matters = makeAgentAwarenessEventFilter();
        return ThreadManagement.streamDomainEventsFiltered(threads, {
          eventTypes: AGENT_AWARENESS_EVENT_TYPES,
          // A chat whose last publish failed takes any sign of life as a reason to try again.
          filter: (event) =>
            matters(event) ||
            (publishRetries.has(event.threadId) && shouldPublishAgentAwarenessEvent(event)),
        });
      });
      yield* forkParked(
        Stream.runForEach(awarenessEvents, (event) => {
          const threadId = eventThreadId(event);
          if (!shouldPublishAgentAwarenessEvent(event)) {
            return Effect.void;
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
    },
  );

  return AgentAwarenessRelay.of({
    publishThread,
    drain: worker.drain,
    requestCatchUp: () =>
      Effect.sync(() => {
        cachedSecretStrings.clear();
      }).pipe(Effect.andThen(Queue.offer(catchUpRequests, undefined)), Effect.asVoid),
    start,
  });
});

export const layer = Layer.effect(AgentAwarenessRelay, make);
