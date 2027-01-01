import { lookBatches, readPicks } from "../sessionBoxes/existingLooks.ts";
import * as BoxFaces from "../sessionBoxes/boxFaces.ts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  ThreadId,
  isHelperThreadId,
  type ChatAttachment,
  type MessageId,
  type OrchestrationV2Run,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  AUTO_TITLE_COMMAND_PREFIX,
  AUTO_TITLE_WORK_MS,
  autoTitleFor,
  boxTitles,
  subscribeRetitle,
  type RetitleCandidate,
} from "../sessionBoxes/boxNamerCache.ts";
import { titleAppearance, titlePictures } from "../sessionBoxes/boxFaces.ts";
import * as ChatTabs from "../sessionBoxes/chatTabs.ts";

import { formatThreadTitleContext } from "@t3tools/provider-core/server/threadTitleContext";
export { formatThreadTitleContext } from "@t3tools/provider-core/server/threadTitleContext";

/**
 * The messages a regenerated title is judged on. Wake-ups from monitors, subagents and
 * restarts are stored as user messages, but they say nothing about what the owner asked
 * for, and in a long chat they outnumber the owner's own messages. A chat whose every
 * user message came from an agent (a subagent's brief) keeps them all.
 */
export function titleContextMessages<
  M extends { readonly role: string; readonly createdBy: string; readonly streaming: boolean },
>(messages: ReadonlyArray<M>): M[] {
  const settled = messages.filter((message) => !message.streaming);
  const written = settled.filter(
    (message) => message.role !== "user" || message.createdBy !== "agent",
  );
  return written.some((message) => message.role === "user") ? written : settled;
}

/**
 * A title is a few words. Each provider allows its text generation three minutes, which
 * with retries left a chat dimmed as "Regenerating title" for nine when a provider hung.
 */
export const TITLE_GENERATION_LIMIT = Duration.minutes(2);

/** After this many more turns, a chat whose title still can't be written keeps the one it has. */
const TITLE_TRIES_AFTER_TURNS = 3;
const TITLE_AGAIN_PREFIX = "title-again:";

export class ThreadTitleRegenerationService extends Context.Service<
  ThreadTitleRegenerationService,
  {
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly requestId: CommandId;
      readonly kind:
        | { readonly type: "initial"; readonly messageId: MessageId }
        | { readonly type: "regenerate" };
    }) => Effect.Effect<
      void,
      | OrchestratorV2Error
      | ProjectStore.ProjectStoreV2Error
      | ServerSettingsError
      // `complete` dispatches thread.title.regeneration.complete, a command
      // the enablement chokepoint never gates; the type stays accurate anyway.
      | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
    >;
  }
>()("t3/orchestration-v2/ThreadTitleRegenerationService") {}

const encodeSelection = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const make = Effect.gen(function* () {
  const chatTabs = Option.getOrElse(
    yield* Effect.serviceOption(ChatTabs.ChatTabs),
    () => ChatTabs.make().store,
  );
  const boxFaces = Option.getOrElse(
    yield* Effect.serviceOption(BoxFaces.BoxFaces),
    () => BoxFaces.make().store,
  );

  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;

  type Outcome =
    | { readonly type: "stale" }
    | {
        readonly type: "complete";
        readonly title?: string;
        readonly failure?: string;
        readonly pick?: ReturnType<typeof titleAppearance>;
        /** The model failed, or could not tell what the chat is about. */
        readonly unclear?: boolean;
      };

  /** Chats still without a real title: the one they have, and the turns it was tried after. */
  const unclearTitles = new Map<
    ThreadId,
    {
      readonly title: string;
      readonly tries: number;
      readonly triedAfter?: OrchestrationV2Run["id"] | undefined;
    }
  >();
  // The agent's answer says what a chat is about when its first message didn't, and by then a
  // model that was down or at its limit may be back.
  const titleAgain = (run: Pick<OrchestrationV2Run, "id" | "threadId">) =>
    Effect.gen(function* () {
      const unclear = unclearTitles.get(run.threadId);
      if (unclear === undefined || unclear.triedAfter === run.id) return;
      const { thread } = yield* threads.getThreadRecords(run.threadId, []);
      if (thread.titleRegeneration) return;
      if (
        thread.title !== unclear.title ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        boxTitles.isByHand(thread.id)
      ) {
        unclearTitles.delete(run.threadId);
        return;
      }
      unclearTitles.set(run.threadId, {
        ...unclear,
        tries: unclear.tries + 1,
        triedAfter: run.id,
      });
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`${TITLE_AGAIN_PREFIX}${run.id}`),
        threadId: run.threadId,
        expectedTitle: unclear.title,
        regenerateTitle: true,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not title a chat again.", { threadId: run.threadId, cause }),
      ),
    );

  const execute: ThreadTitleRegenerationService["Service"]["execute"] = Effect.fn(
    "ThreadTitleRegenerationService.execute",
  )(function* (input) {
    const outcome: Outcome = yield* Effect.gen(function* () {
      const projection = yield* threads.getThreadRecords(
        input.threadId,
        ["messages"],
        input.kind.type === "initial"
          ? { messageIds: [input.kind.messageId] }
          : { messageRoles: ["user", "assistant"] },
      );
      if (projection.thread.titleRegeneration?.requestId !== input.requestId) {
        return { type: "stale" as const };
      }

      const project = yield* projects.get(projection.thread.projectId);
      if (Option.isNone(project)) {
        return { type: "complete" as const, failure: "This project is no longer available." };
      }

      let context: {
        readonly message: string;
        readonly attachments: ReadonlyArray<ChatAttachment>;
      };
      if (input.kind.type === "initial") {
        const messageId = input.kind.messageId;
        const message = projection.messages.find(
          (candidate) => candidate.id === messageId && !candidate.streaming,
        );
        // Chips are written as their labels, so a chat started from another chat's chip is
        // titled after that chat rather than its link.
        context =
          message === undefined
            ? { message: "", attachments: [] }
            : {
                message: replaceComposerContextReferences(message.text, (chip) => chip.label),
                attachments: message.attachments,
              };
      } else {
        context = formatThreadTitleContext(titleContextMessages(projection.messages));
      }
      if (context.message.length === 0 && context.attachments.length === 0) {
        return { type: "complete" as const, failure: "This chat has no finished messages yet." };
      }

      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        projection.thread.projectId,
      ).settings;
      // A chat not yet in a tab (or deliberately in none) is filed in the same reply.
      const offerTabs = !chatTabs.isFiled(input.threadId);
      const result = yield* textGeneration.generateThreadTitle({
        cwd: projection.thread.worktreePath ?? project.value.workspaceRoot,
        message: context.message,
        attachments: context.attachments,
        ...(input.kind.type === "regenerate" ? { previousTitle: projection.thread.title } : {}),
        modelSelection: settings.textGenerationModelSelection,
        // The same reply picks the chat's icon from the box pictures.
        pictures: titlePictures(),
        ...(offerTabs ? { tabs: chatTabs.promptTabs() } : {}),
      });
      const generatedTitle = result.title.trim();
      // "No tab" for a vague first message waits for the refined title to decide.
      if (offerTabs && result.tab !== undefined && (result.tab !== "" || !result.needsRefinement)) {
        chatTabs.fileByModel({
          threadId: input.threadId,
          tab: result.tab,
          title: generatedTitle === "New thread" ? projection.thread.title : generatedTitle,
          now: yield* Clock.currentTimeMillis,
        });
      }
      if (!generatedTitle || generatedTitle === "New thread") {
        return {
          type: "complete" as const,
          failure: "The model returned no title. Try again.",
          unclear: result.needsRefinement === true,
        };
      }
      if (generatedTitle === projection.thread.title.trim()) {
        return { type: "complete" as const, unclear: result.needsRefinement === true };
      }
      return {
        type: "complete" as const,
        title: generatedTitle,
        pick: titleAppearance(result.icon),
        unclear: result.needsRefinement === true,
      };
    }).pipe(
      Effect.retry({
        times: input.kind.type === "initial" ? 2 : 0,
        while: (error) => error._tag !== "TextGenerationError" || error.reason !== "usage_limit",
        schedule: Schedule.exponential("2 seconds"),
      }),
      Effect.timeoutOrElse({
        duration: TITLE_GENERATION_LIMIT,
        orElse: () =>
          Effect.logWarning("Thread title generation took too long", {
            threadId: input.threadId,
            requestId: input.requestId,
          }).pipe(
            Effect.as({
              type: "complete" as const,
              unclear: true,
              failure: "The title model took too long. Try again.",
            }),
          ),
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        const failure =
          error?._tag === "TextGenerationError" && error.reason === "usage_limit"
            ? "The title model reached its usage limit. Try again later."
            : "The title model failed. Try again.";
        return Effect.logWarning("Thread title generation failed", {
          threadId: input.threadId,
          requestId: input.requestId,
          cause,
        }).pipe(Effect.as({ type: "complete" as const, unclear: true, failure }));
      }),
    );

    if (outcome.type === "stale") {
      return;
    }
    const automatic =
      input.kind.type === "initial" || input.requestId.startsWith(TITLE_AGAIN_PREFIX);
    const { storedEvents } = yield* threads.dispatch({
      type: "thread.title.regeneration.complete",
      ...(!automatic && outcome.failure ? { failure: outcome.failure } : {}),
      commandId: CommandId.make(`${input.requestId}:title-complete`),
      threadId: input.threadId,
      requestId: input.requestId,
      ...(outcome.title === undefined ? {} : { title: outcome.title }),
      ...(outcome.pick?.look ? { titleLook: outcome.pick.look } : {}),
    });
    // A manual rename or newer request may have superseded this one during the model call.
    if (
      !storedEvents.some(
        ({ event }) =>
          event.type === "thread.metadata-updated" && event.payload.id === input.threadId,
      )
    )
      return;
    const { tries, triedAfter } = unclearTitles.get(input.threadId) ?? { tries: 0 };
    unclearTitles.delete(input.threadId);
    if (outcome.pick?.face) boxFaces.set(input.threadId, outcome.pick.face);
    if (outcome.unclear && tries < TITLE_TRIES_AFTER_TURNS && automatic) {
      const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"]);
      unclearTitles.set(input.threadId, { title: thread.title, tries, triedAfter });
      // The turn may have ended while the title was being written.
      const ended = runs.findLast((run) => run.status === "completed");
      if (ended !== undefined && input.kind.type === "initial") yield* titleAgain(ended);
    }
  });

  yield* ThreadManagementService.streamDomainEventsFiltered(threads, {
    eventTypes: ["run.updated"],
    filter: (event) =>
      event.type === "run.updated" &&
      event.payload.status === "completed" &&
      unclearTitles.has(event.payload.threadId),
  }).pipe(
    Stream.runForEach((event) =>
      event.type === "run.updated" ? titleAgain(event.payload) : Effect.void,
    ),
    Effect.catchCause((cause) => Effect.logWarning("Titles are no longer tried again", { cause })),
    Effect.forkScoped,
  );

  // Titles follow the work: when the local box namer reads that a chat has moved on from
  // its title and stayed there, the chat takes what it is on now as its title.
  const retitle = (candidate: RetitleCandidate) =>
    Effect.gen(function* () {
      const projection = yield* threads.getThreadRecords(ThreadId.make(candidate.threadId), [
        "runs",
      ]);
      const latest = projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
      const title = autoTitleFor({
        candidate,
        thread: projection.thread,
        latestRun:
          latest === undefined
            ? null
            : {
                startedAtMs:
                  latest.startedAt === null ? null : DateTime.toEpochMillis(latest.startedAt),
                endedAtMs:
                  latest.completedAt === null ? null : DateTime.toEpochMillis(latest.completedAt),
              },
        nowMs: yield* Clock.currentTimeMillis,
      });
      if (title === null) return false;
      boxTitles.retitled(candidate.requestId);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`${AUTO_TITLE_COMMAND_PREFIX}${candidate.requestId}`),
        threadId: projection.thread.id,
        expectedTitle: candidate.title,
        title,
      });
      return true;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not retitle a chat.", {
              threadId: candidate.threadId,
              cause,
            }).pipe(Effect.as(false)),
      ),
    );
  // A request the next one agrees with retitles at once; a single one once the agent has
  // worked on it a while, checked a few times as the work goes on.
  const followUp = (candidate: RetitleCandidate) =>
    candidate.settled
      ? retitle(candidate)
      : retitle(candidate).pipe(
          Effect.delay(Duration.millis(AUTO_TITLE_WORK_MS)),
          Effect.repeat({
            times: 3,
            until: (done) => done,
            schedule: Schedule.spaced("3 minutes"),
          }),
        );
  // Subscribed while the service is built, so no candidate is missed before the loop runs.
  const candidates = yield* Queue.unbounded<RetitleCandidate>();
  yield* Effect.acquireRelease(
    Effect.sync(() => subscribeRetitle((candidate) => Queue.offerUnsafe(candidates, candidate))),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  yield* Queue.take(candidates).pipe(
    Effect.flatMap((candidate) => followUp(candidate).pipe(Effect.forkScoped)),
    Effect.forever,
    Effect.forkScoped,
  );

  // Once: file the chats there were before tabs, from their titles, a batch per reply.
  const sortExistingChats = Effect.gen(function* () {
    if (chatTabs.existingSorted()) return;
    const snapshot = yield* threads.getShellSnapshot({ location: "active" });
    const unfiled = snapshot.threads
      .filter(
        (thread) =>
          thread.lineage.parentThreadId === null &&
          !isHelperThreadId(thread.id) &&
          thread.title.trim().length > 0 &&
          thread.title !== "New thread" &&
          !chatTabs.isFiled(thread.id),
      )
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )
      .slice(0, EXISTING_SORT_LIMIT);
    if (unfiled.length === 0) return chatTabs.markExistingSorted();
    // Titles run in a project's folder; any will do for a list of titles.
    const project = yield* projects.get(unfiled[0]!.projectId);
    if (Option.isNone(project)) return;
    const modelSelection = (yield* serverSettings.getSettings).textGenerationModelSelection;
    for (let start = 0; start < unfiled.length; start += EXISTING_SORT_BATCH) {
      const batch = unfiled.slice(start, start + EXISTING_SORT_BATCH);
      const result = yield* textGeneration.generateChatTabs({
        cwd: project.value.workspaceRoot,
        modelSelection,
        tabs: chatTabs.promptTabs(),
        chats: batch.map((thread, index) => ({ id: `c${index + 1}`, title: thread.title })),
      });
      const tabById = new Map(result.assignments.map((entry) => [entry.id, entry.tab]));
      const now = yield* Clock.currentTimeMillis;
      batch.forEach((thread, index) => {
        const tab = tabById.get(`c${index + 1}`);
        if (tab !== undefined)
          chatTabs.fileByModel({ threadId: thread.id, tab, title: thread.title, now });
      });
    }
    chatTabs.markExistingSorted();
    yield* Effect.logInfo("Sorted existing chats into tabs.", { chats: unfiled.length });
  }).pipe(
    Effect.delay(EXISTING_SORT_DELAY),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not sort existing chats into tabs; trying at next start.", {
            cause,
          }),
    ),
  );
  yield* Effect.forkScoped(sortExistingChats);

  // No transcripts or project folders in the prompt. Sort the first small
  // batch for immediate use, then work through the rest one batch at a time.
  const existingLooks = Effect.gen(function* () {
    if (chatTabs.looksPicked()) return;
    const snapshot = yield* threads.getShellSnapshot();
    const settings = yield* serverSettings.getSettings;
    type Choice = { selection: typeof settings.textGenerationModelSelection; key: string };
    const choices = new Map<string, Choice>();
    let pending = [...snapshot.threads, ...snapshot.archivedThreads];
    const modelFor = (t: (typeof pending)[number]) => {
      const cached = choices.get(t.projectId);
      if (cached) return cached;
      const selection = resolveProjectSettings(settings, t.projectId).settings
        .textGenerationModelSelection;
      const entry = { selection, key: encodeSelection(selection) };
      choices.set(t.projectId, entry);
      return entry;
    };
    let writes = 0;
    let calls = 0;
    let complete = true;
    // One small head start for each model's pinned/working chats. A miss
    // gets another chance before the backlog of finished helpers.
    const initial = lookBatches(pending, modelFor);
    const priority = initial.filter((b) => b.rank <= 1);
    pending = initial.filter((b) => b.rank > 1).flatMap((b) => b.rows.flat());
    const failures = new Map<string, number>();
    for (const round of ["priority", 50, 20, 10] as const) {
      const batches = round === "priority" ? priority : lookBatches(pending, modelFor, round);
      if (round !== "priority") {
        if (!batches.length) break;
        pending = [];
      }
      if (round === 20 || round === 10) {
        // Bound calls to a down provider. Retry only unresolved titles,
        // regrouped into smaller requests, with a longer pause after outages.
        if ([...failures.values()].some((n) => n >= 3)) yield* Effect.sleep("2 minutes");
        failures.clear();
      }
      for (const { key, selection, rows } of batches) {
        if ((failures.get(key) ?? 0) >= 3) {
          pending.push(...rows.flat());
          continue;
        }
        // Prefer a current project. Some old conversations have outlived their folders.
        let cwd: string | undefined;
        for (const projectId of new Set(rows.flat().map((t) => t.projectId))) {
          const project = yield* projects.get(projectId);
          if (Option.isSome(project) && !project.value.deletedAt) {
            cwd = project.value.workspaceRoot;
            break;
          }
        }
        if (!cwd) {
          complete = false;
          continue;
        }
        if (calls++ > 0) yield* Effect.sleep("20 seconds");
        const result = yield* textGeneration
          .generateChatTabs({
            cwd,
            modelSelection: selection,
            tabs: [],
            looksOnly: true,
            chats: rows.map(([t], index) => ({
              id: "c" + (index + 1),
              title: t!.title.slice(0, 200),
            })),
          })
          .pipe(Effect.timeout(TITLE_GENERATION_LIMIT), Effect.option);
        const picks = Option.isSome(result) ? readPicks(result.value.assignments, rows.length) : [];
        failures.set(key, picks.some(Boolean) ? 0 : (failures.get(key) ?? 0) + 1);
        for (const [i, threadsWithTitle] of rows.entries()) {
          const code = picks[i];
          if (!code) {
            pending.push(...threadsWithTitle);
            continue;
          }
          for (const thread of threadsWithTitle) {
            const saved = yield* threads
              .dispatch({
                type: "thread.metadata.update",
                threadId: thread.id,
                commandId: CommandId.make("background-look-v2:" + thread.id),
                appearancePatch: { suggested: { code, forTitle: thread.title } },
              })
              .pipe(Effect.option);
            if (Option.isNone(saved)) complete = false;
            // Give the writer time for live turns even if thousands of children share a title.
            if (++writes % 8 === 0) yield* Effect.sleep("100 millis");
          }
        }
      }
    }
    if (complete && !pending.length) chatTabs.markLooksPicked();
  }).pipe(
    Effect.delay("15 seconds"),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning(
            "Chat background selection paused. Unfinished chats will resume at the next launch.",
          ),
    ),
  );
  yield* Effect.forkScoped(existingLooks);

  return ThreadTitleRegenerationService.of({ execute });
});

/** The one-off sort waits out startup, then files this many chats, newest first. */
const EXISTING_SORT_DELAY = Duration.seconds(45);
const EXISTING_SORT_LIMIT = 400;
const EXISTING_SORT_BATCH = 50;

export const layer = Layer.effect(ThreadTitleRegenerationService, make);
