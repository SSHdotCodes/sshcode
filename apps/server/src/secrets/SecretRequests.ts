/**
 * SecretRequests - secrets an agent asks the user for.
 *
 * The user's answer goes straight to the server's secret store under a
 * one-use SecretRef; orchestration records only the request, status and handles.
 * A tool that needs the value takes the ref and consumes it, so the value
 * never reaches the transcript, projections, clients, or model context.
 * A `file` request instead moves its value to an owner-only file for the
 * agent's own shell (sudo passwords, CLI tokens).
 *
 * A saved value is in exactly one place, under its ref or in its file, for 24
 * hours from the save. `collect` moves it between the two, so an agent that
 * chose the wrong one never has to ask the user again; a used ref or a deleted
 * file leaves nothing to move.
 *
 * @module SecretRequests
 */
import {
  type ApiKeyError,
  CommandId,
  fitsSecretRequest,
  SecretRef,
  SecretRequestError,
  TurnItemId,
  type NodeId,
  type ProjectId,
  type RunId,
  type SecretRequestAnswerInput,
  type ThreadId,
} from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem has no lstat.
import * as NodeFS from "node:fs";

import * as ProjectService from "../project/ProjectService.ts";
import { keyChat } from "./ProjectAccess.ts";
import { repositoryAt } from "./ProjectWorkspace.ts";
import * as ApiKeyStore from "./ApiKeyStore.ts";
import { secretCardRequestId, type SecretCard } from "./SecretCards.ts";
import * as Redacted from "effect/Redacted";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readThemeFileGuarded as readRegularFile } from "../environmentTheme.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const SECRET_REF_PREFIX = "secret-ref:";
/** Store name for a ref's value; refs are fixed-length hex, so names stay short and safe. */
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
/** A value nobody used within this long is dropped; the agent can ask again. */
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
/** What the store leaves when the server ends halfway through saving a value. */
const STORE_LEFTOVER_PATTERN = /^secret-request-[0-9a-f]{32}\.bin\..+\.tmp$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;
/** Far above any key or credential file. */
const SECRET_FILE_MAX_BYTES = 1024 * 1024;

/**
 * Each value a request asks for has exactly one ref, derived from where it
 * was asked (and, on a card with fields, the field's index). Its length never
 * depends on the thread id, so the store's file names stay within filesystem
 * limits, and the requesting tool finds it without a second record.
 * Unguessable without the server's own salt.
 */
const refFor = (salt: string, threadId: ThreadId, turnItemId: string, part?: number) =>
  SecretRef.make(
    `${SECRET_REF_PREFIX}${NodeCrypto.createHmac("sha256", salt)
      .update(`${threadId}\u0000${turnItemId}${part === undefined ? "" : `\u0000${part}`}`)
      .digest("hex")
      .slice(0, 32)}`,
  );

/** A ref's value, the project it was entered for, and when it was saved. */
const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, savedAt: Schema.Number }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

/** A card the server can record an answer on. */
type AnswerableCard = SecretCard & { readonly runId: RunId; readonly nodeId: NodeId };

/** When the sweep deletes a value, as an ISO time. */
const deletionTime = (savedAt: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(savedAt + SECRET_REF_TTL_MS));

const allRemoved = (results: ReadonlyArray<boolean>) =>
  results.every(Boolean)
    ? Effect.void
    : Effect.fail(new SecretRequestError({ reason: "store_failed" }));

/** What is at a path itself, never what a link there points to. */
const lstat = (file: string) =>
  Effect.try({
    try: () => NodeFS.lstatSync(file, { throwIfNoEntry: false }),
    catch: (cause) => new SecretRequestError({ reason: "read_failed", cause }),
  });

/** Like `lstat`, for a value about to be read: a link or a pipe put in its place is refused. */
const lstatValue = (file: string) =>
  lstat(file).pipe(
    Effect.filterOrFail(
      (info) => info === undefined || info.isFile(),
      () => new SecretRequestError({ reason: "read_failed" }),
    ),
  );

/** When a file's value was saved. Touching it moves one of these times, so the earlier one counts. */
const fileTime = (info: NodeFS.Stats) =>
  Math.min(info.mtime.getTime(), info.birthtime.getTime() || Infinity);

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly projectCommands?: NonNullable<ApiKeyStore.ApiKeyStore["Service"]["projectCommands"]>;
    readonly manageApiKeys: ApiKeyStore.ApiKeyStore["Service"]["manage"];
    /**
     * Answers a pending request in a thread. Saving stores the value under a
     * new ref and queues a handle-only notice to the asking thread.
     */
    readonly answer: (
      input: SecretRequestAnswerInput,
      privateKeyAccess?: boolean,
    ) => Effect.Effect<void, SecretRequestError>;
    /**
     * A saved request's value as the asking agent wants it now: its one-use ref, or an owner-only
     * file. One per field, in order, and all or none. Fails with `value_gone` once the ref was used
     * or 24 hours passed; only then is asking the user again right.
     */
    readonly collect: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
      readonly delivery: "secretRef" | "file";
    }) => Effect.Effect<CollectedSecret, SecretRequestError>;
    /**
     * Reads and deletes a ref's value. Fails for unknown or used refs, and
     * for refs entered in another project.
     */
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
  }
>()("t3/secrets/SecretRequests") {}

/** Refs, or files with the ISO time the first of them is deleted. */
export type CollectedSecret =
  | { readonly refs: ReadonlyArray<SecretRef> }
  | { readonly files: ReadonlyArray<string>; readonly deletedAt: string };

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const apiKeys = yield* ApiKeyStore.ApiKeyStore;
  const projects = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectService.ProjectService),
  );
  const answerLock = yield* Semaphore.make(1);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const salt = Buffer.from(
    yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie),
  ).toString("hex");

  const answer: SecretRequests["Service"]["answer"] = (input, privateKeyAccess = false) =>
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "secret_request.answer": input.answer.type,
      });
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemIds: [input.turnItemId],
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
      if (records.thread.archivedAt != null || records.thread.deletedAt != null) {
        return yield* new SecretRequestError({ reason: "thread_unavailable" });
      }
      const found = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (found?.type !== "secret_request" || found.runId === null || found.nodeId === null) {
        return yield* new SecretRequestError({ reason: "not_found" });
      }
      const item: AnswerableCard = { ...found, runId: found.runId, nodeId: found.nodeId };
      if (!privateKeyAccess) {
        return yield* new SecretRequestError({ reason: "settings_write_required" });
      }
      const access = item.apiKey?.access;
      const apiKeyRequestId =
        item.apiKey === undefined || access
          ? undefined
          : `api-key:${refFor(salt, input.threadId, item.id)}`;
      if (access && (input.answer.type === "save" || input.answer.type === "use-saved"))
        return yield* new SecretRequestError({ reason: "load_failed" });
      if (input.answer.type === "approve-project") {
        // A save from an old client can never mean "approve". Re-read both
        // the host folder and the key selection before accepting this card.
        const changed = () => new SecretRequestError({ reason: "project_changed" });
        if (
          !access ||
          !apiKeys.projectCommands ||
          !apiKeys.peer ||
          input.threadId !== access.chat.id ||
          apiKeys.peer.machine !== access.chat.device
        )
          return yield* changed();
        if (item.secretStatus !== "pending")
          return yield* new SecretRequestError({ reason: "already_answered" });
        const repo = input.answer.scope === "repo" ? access.repo : undefined;
        if (input.answer.scope === "repo") {
          if (!projects || !repo || records.thread.worktreePending) return yield* changed();
          const current = yield* projects
            .getById(records.thread.projectId)
            .pipe(Effect.mapError(changed));
          if (Option.isNone(current)) return yield* changed();
          const live = yield* Effect.promise(() =>
            repositoryAt(records.thread.worktreePath ?? current.value.workspaceRoot),
          );
          if (!live || live.root !== repo.root || live.name !== repo.name) return yield* changed();
        }
        const commands = apiKeys.projectCommands;
        const summary =
          "Approved " +
          access.keys.map((k) => k.title).join(", ") +
          " for " +
          (repo ? repo.name : "this chat") +
          ".";
        return yield* allowAndRecord(
          item,
          commands.approve(input.threadId, access, repo).pipe(
            Effect.mapError(changed),
            Effect.map((approval) => ({ undo: commands.revoke(approval) })),
          ),
          () => ({
            summary,
            next: "Call prepare_api_key with the requested names together and run the returned command.",
          }),
        );
      }
      // Saving a key from this chat's card is also the approval to use it here. Without that
      // approval the owner only gets the usual access card, so a failure is not theirs to fix.
      const finishKey = (id: string) =>
        apiKeys.finalize(id).pipe(
          // No key of this card's own: another device answered it with a saved one.
          Effect.mapError(
            (error) =>
              new SecretRequestError({
                reason: error.reason === "unavailable" ? "already_answered" : "store_failed",
              }),
          ),
          // Only the first time: a repeated answer must not bring back an approval the owner revoked.
          Effect.flatMap((usableNow) =>
            usableNow && apiKeys.projectCommands
              ? apiKeys.projectCommands
                  .approveSaved(
                    keyChat(apiKeys.projectCommands.machine, input.threadId, records.thread.title),
                    id,
                  )
                  .pipe(Effect.ignore)
              : Effect.void,
          ),
          Effect.uninterruptible,
        );
      if (
        item.secretStatus === "saved" &&
        apiKeyRequestId !== undefined &&
        input.answer.type === "save"
      ) {
        yield* finishKey(apiKeyRequestId);
        return;
      }
      if (item.secretStatus !== "pending") {
        return yield* new SecretRequestError({ reason: "already_answered" });
      }
      const reply = input.answer;
      const refs = refsFor(input.threadId, item);
      // What this card's answers have kept so far. An earlier one may have been cut off before it
      // could clean up, so every answer starts by removing it.
      const discard =
        apiKeyRequestId === undefined
          ? removeSaved(refs)
          : apiKeys
              .remove(apiKeyRequestId)
              .pipe(Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })));
      if (reply.type === "use-saved" && item.apiKey !== undefined) {
        const { name, provider, savedId } = item.apiKey;
        // Confirming names the provider of the key this card is about. Any other pick must be one
        // the card could offer.
        const confirms = provider !== undefined && savedId === reply.keyId;
        return yield* allowAndRecord(
          item,
          discard.pipe(
            Effect.andThen(
              apiKeys
                .allowSaved({
                  id: reply.keyId,
                  thread: { id: input.threadId, title: records.thread.title },
                  name,
                  ...(confirms ? { provider } : {}),
                  fits: (key) => confirms || fitsSecretRequest(item, key),
                })
                .pipe(Effect.mapError(savedKeyError)),
            ),
          ),
          (allowed) => ({
            summary: `Approved ${allowed.label} for this chat.`,
            next: `Call prepare_api_key with ${allowed.use} and run the returned command.`,
          }),
        );
      }
      // The owner's saved key answers a secret card with a copy of its own, kept and deleted like
      // a pasted value. The key itself stays in the vault, and the copy never outlives it.
      const picked =
        reply.type === "use-saved"
          ? yield* apiKeys
              .readSaved(reply.keyId, (key) => fitsSecretRequest(item, key))
              .pipe(Effect.mapError(savedKeyError))
          : undefined;
      const save =
        picked !== undefined
          ? { values: [Redacted.value(picked.value)] }
          : reply.type === "decline" || reply.type === "use-saved"
            ? undefined
            : "secrets" in reply
              ? { values: reply.secrets }
              : { values: [reply.secret], scope: reply.scope, expiresAt: reply.expiresAt };
      // One value per field. An app from before fields sends one value for every
      // card; it can still decline one with fields, but not save it.
      if (save !== undefined && save.values.length !== refs.length) {
        return yield* new SecretRequestError({ reason: "load_failed" });
      }

      /** Keeps a pasted key in the vault, unusable until its card is recorded as saved. */
      const keepKey = (
        apiKey: NonNullable<SecretCard["apiKey"]>,
        asked: NonNullable<typeof save>,
      ) =>
        Effect.gen(function* () {
          yield* discard;
          const saved = yield* apiKeys
            .save({
              ...(apiKeyRequestId === undefined ? {} : { requestId: apiKeyRequestId }),
              name: apiKey.name,
              provider: apiKey.provider,
              label: item.label,
              threadId: input.threadId,
              scope: asked.scope ?? "chat",
              expiresAt: asked.expiresAt ?? null,
              value: Redacted.make(asked.values[0]!),
            })
            .pipe(Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })));
          return {
            receipt: `Saved ${saved.label} · ${saved.scope === "all" ? "all chats" : "this chat"}`,
            next: `Call prepare_api_key with ${apiKey.name} to get a command; never ask for the value in chat.`,
          };
        });
      /** Keeps any other secret under its refs, or in its files when the card asks for those. */
      const keepValues = (values: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const { projectId } = records.thread;
          const now = yield* Clock.currentTimeMillis;
          const savedAt = Math.min(now, (picked?.key.expiresAt ?? Infinity) - SECRET_REF_TTL_MS);
          // The stored value is replaced below, but a file already there would be handed out as is.
          yield* removeFiles(refs);
          yield* Effect.forEach(
            refs,
            (ref, part) => storeValue(ref, { projectId, value: values[part]!, savedAt }),
            { discard: true },
          );
          const named = (what: string, handles: ReadonlyArray<string>) =>
            item.fields === undefined
              ? [`${what}: ${handles[0]}`]
              : item.fields.map((field, part) => `${field.label} ${what}: ${handles[part]}`);
          if (item.delivery !== "file")
            return {
              next: `${named("secretRef", refs).join(". ")}\nIt works once, in a tool that takes a secretRef. For commands, call request_secret with clientRequestId "${secretCardRequestId(item.id)}" and delivery "file".`,
            };
          const files = yield* Effect.forEach(refs, (ref) => moveToFile(ref, projectId));
          const deletedAt = deletionTime(savedAt);
          return {
            next:
              item.fields === undefined
                ? `File: ${files[0]}. Read it inside commands, never print it. It is deleted ${deletedAt}; a key needed longer uses request_api_key.`
                : `${named("file", files).join(". ")}. Read them inside commands, never print them. They are deleted ${deletedAt}; a key needed longer uses request_api_key.`,
          };
        }).pipe(consumeLock.withPermits(1));

      // From here a window that disconnects can only cancel the wait for the card's record. Like
      // every other failure, that leaves nothing behind unless the card says it was saved.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (save === undefined) {
            yield* discard;
            const declined = `The user declined "${item.label}".`;
            const { failure } = yield* recordAnswer(
              item,
              { secretStatus: "declined", answerNotice: declined, answerNoticeSummary: declined },
              restore,
            );
            if (failure !== undefined) return yield* failure;
            return;
          }
          const summary =
            picked === undefined
              ? `The user saved "${item.label}".`
              : `The user chose the saved key "${picked.key.label}" for "${item.label}".`;
          const kept: { readonly next: string; readonly receipt?: string } = yield* (
            item.apiKey === undefined ? keepValues(save.values) : keepKey(item.apiKey, save)
          ).pipe(Effect.onError(() => discard.pipe(Effect.ignore)));
          const { card, failure } = yield* recordAnswer(
            item,
            {
              secretStatus: "saved",
              answerNotice: `${summary} ${kept.next}`,
              answerNoticeSummary: kept.receipt ?? summary,
            },
            restore,
          );
          if (failure !== undefined) {
            // A card that cannot be read may say saved, and then the agent is owed its value.
            if (card !== undefined) yield* discard.pipe(Effect.ignore);
            return yield* failure;
          }
          if (apiKeyRequestId !== undefined) yield* finishKey(apiKeyRequestId);
        }),
      );
    }).pipe(answerLock.withPermits(1), Effect.withSpan("SecretRequests.answer"));

  const savedKeyError = (error: ApiKeyError) =>
    new SecretRequestError({
      reason: error.reason === "storage" ? "store_failed" : "saved_key_unavailable",
    });

  /**
   * Records a card's answer. The card as stored afterwards decides, because a dispatch can fail or
   * be interrupted after its commit: `failure` is set unless the card now has this very answer, and
   * `card` is missing when it could not be read. Runs uninterrupted, except for what `restore` lets go.
   */
  const recordAnswer = (
    item: AnswerableCard,
    answered: {
      readonly secretStatus: "saved" | "declined";
      readonly answerNotice: string;
      readonly answerNoticeSummary: string;
    },
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = identity,
  ) =>
    Effect.gen(function* () {
      const { threadId, runId, nodeId, label, reason, placeholder, apiKey, delivery, fields } =
        item;
      const dispatched = yield* restore(
        threadManagement.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(`secret-request:${item.id}:${answered.secretStatus}`),
          threadId,
          runId,
          nodeId,
          turnItemId: item.id,
          label,
          reason,
          ...(placeholder === undefined ? {} : { placeholder }),
          ...(apiKey === undefined ? {} : { apiKey }),
          ...(delivery === undefined ? {} : { delivery }),
          ...(fields === undefined ? {} : { fields }),
          ...answered,
        }),
      ).pipe(Effect.exit);
      const stored = yield* threadManagement
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemIds: [item.id],
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(Effect.exit);
      const card = Exit.isSuccess(stored)
        ? stored.value.turnItems.find((candidate) => candidate.id === item.id)
        : undefined;
      if (card?.type === "secret_request" && card.secretStatus === answered.secretStatus)
        return { card, failure: undefined };
      return {
        card,
        failure: Exit.isFailure(dispatched)
          ? new SecretRequestError({
              reason: "record_failed",
              cause: Cause.squash(dispatched.cause),
            })
          : new SecretRequestError({ reason: card ? "already_answered" : "record_failed" }),
      };
    });

  /**
   * Grants a chat the use of saved keys, then records its card. Nothing usable may be left behind
   * when cancellation wins the race with this tap, so a card that did not become "saved" undoes
   * the grant.
   */
  const allowAndRecord = <A extends { readonly undo: Effect.Effect<void, ApiKeyError> }>(
    item: AnswerableCard,
    allow: Effect.Effect<A, SecretRequestError>,
    notice: (allowed: A) => { readonly summary: string; readonly next: string },
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const allowed = yield* allow;
        const { summary, next } = notice(allowed);
        const { failure } = yield* recordAnswer(item, {
          secretStatus: "saved",
          answerNotice: `${summary} ${next}`,
          answerNoticeSummary: summary,
        });
        if (failure === undefined) return;
        yield* allowed.undo.pipe(
          Effect.mapError(() => new SecretRequestError({ reason: "store_failed" })),
        );
        return yield* failure;
      }),
    );

  /** The refs for each value a card asks for, in field order. */
  const refsFor = (
    threadId: ThreadId,
    item: { readonly id: string; readonly fields?: ReadonlyArray<unknown> | undefined },
  ) =>
    item.fields === undefined
      ? [refFor(salt, threadId, item.id)]
      : item.fields.map((_, part) => refFor(salt, threadId, item.id, part));

  /** Whether a removal worked. A failure is logged, since the value is still on disk. */
  const removed = (remove: Effect.Effect<void, { readonly _tag: string }>) =>
    remove.pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  /** Removes the files of a card's values, half-written ones too. Fails when one stays on disk. */
  const removeFiles = (refs: ReadonlyArray<SecretRef>) =>
    Effect.forEach(
      refs.flatMap((ref) => {
        const file = fileFor(ref);
        return file === undefined ? [] : [file, `${file}.partial`];
      }),
      (file) => removed(fileSystem.remove(file, { force: true })),
    ).pipe(Effect.flatMap(allRemoved));

  /** Removes what a card's answer saved, wherever its values are by now. */
  const removeSaved = (refs: ReadonlyArray<SecretRef>) =>
    Effect.forEach(refs, (ref) => removed(store.remove(storeName(ref)))).pipe(
      Effect.flatMap((stored) => Effect.andThen(removeFiles(refs), allRemoved(stored))),
      consumeLock.withPermits(1),
    );

  /** Set, not create: a card still pending has no answer yet, so its newest value counts. */
  const storeValue = (ref: SecretRef, stored: typeof StoredSecret.Type) =>
    encodeStored(stored).pipe(
      Effect.orDie,
      Effect.flatMap((encoded) => store.set(storeName(ref), new TextEncoder().encode(encoded))),
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
    );

  // Using a value and moving it are each a read followed by a delete. One at a time keeps two
  // concurrent calls from both reading a ref before either deletes it.
  const consumeLock = yield* Semaphore.make(1);
  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      consumeLock.withPermits(1),
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /** Refuses a link or a pipe in a stored value's place before the store opens it. */
  const lstatStored = (name: string) =>
    store.directory === undefined
      ? Effect.void
      : lstatValue(path.join(store.directory, `${name}.bin`)).pipe(Effect.asVoid);

  /** A live ref's value, left in the store. */
  const readRef = (input: { readonly ref: SecretRef; readonly projectId: ProjectId }) =>
    Effect.gen(function* () {
      if (!REF_PATTERN.test(input.ref))
        return yield* new SecretRequestError({ reason: "invalid_ref" });
      yield* lstatStored(storeName(input.ref));
      const stored = yield* store
        .get(storeName(input.ref))
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isNone(decoded) || decoded.value.projectId !== input.projectId) {
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      }
      if ((yield* Clock.currentTimeMillis) - decoded.value.savedAt > SECRET_REF_TTL_MS) {
        // The hourly sweep retries a removal that fails here.
        yield* removed(store.remove(storeName(input.ref)));
        return yield* new SecretRequestError({ reason: "ref_expired" });
      }
      return decoded.value;
    });

  const consumeRef = (input: { readonly ref: SecretRef; readonly projectId: ProjectId }) =>
    Effect.gen(function* () {
      const { value } = yield* readRef(input);
      // One use: the value moves into whatever consumed it. If it cannot be
      // deleted, it is not handed out, so a ref is never used twice.
      if (!(yield* removed(store.remove(storeName(input.ref))))) {
        return yield* new SecretRequestError({ reason: "consume_failed" });
      }
      return value;
    });

  /** The owner-only file a ref's value moves to; undefined when this server keeps none. */
  const fileFor = (ref: SecretRef) =>
    filesDir === undefined ? undefined : path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));

  /**
   * When a value now in its file was saved, undefined when it has none. The file carries that time
   * as its own, but a command can change it, so it is never later than when the card was answered.
   */
  const fileSavedAt = (ref: SecretRef, answeredAt: number) =>
    Effect.gen(function* () {
      const file = fileFor(ref);
      const info = file === undefined ? undefined : yield* lstatValue(file);
      return info === undefined ? undefined : Math.min(fileTime(info), answeredAt);
    });

  /** When a saved value was saved, as long as it can still be handed out from either place. */
  const requireLive = (ref: SecretRef, projectId: ProjectId, answeredAt: number) =>
    Effect.gen(function* () {
      const savedAt = yield* fileSavedAt(ref, answeredAt);
      if (savedAt === undefined) return (yield* readRef({ ref, projectId })).savedAt;
      if ((yield* Clock.currentTimeMillis) - savedAt > SECRET_REF_TTL_MS) {
        yield* removeFiles([ref]).pipe(Effect.ignore);
        return yield* new SecretRequestError({ reason: "ref_expired" });
      }
      return savedAt;
    });

  // Callers of the two moves below hold `consumeLock`.
  const moveToFile = (ref: SecretRef, projectId: ProjectId) =>
    Effect.gen(function* () {
      const file = fileFor(ref);
      if (filesDir === undefined || file === undefined)
        return yield* new SecretRequestError({ reason: "store_failed" });
      // One use: the file counts as delivered only once the stored copy is gone. A retry with
      // the same clientRequestId gets the file the first call wrote and finishes that removal.
      const removeStored = removed(store.remove(storeName(ref))).pipe(
        Effect.flatMap((gone) =>
          gone ? Effect.succeed(file) : new SecretRequestError({ reason: "consume_failed" }),
        ),
      );
      if ((yield* lstatValue(file)) !== undefined) return yield* removeStored;
      // The stored value goes only after the file is complete, so a failed write can retry.
      const { value, savedAt } = yield* readRef({ ref, projectId });
      const partial = `${file}.partial`;
      const saved = DateTime.toDateUtc(DateTime.makeUnsafe(savedAt));
      yield* fileSystem.makeDirectory(filesDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fileSystem.chmod(filesDir, 0o700)),
        Effect.andThen(fileSystem.remove(partial, { force: true })),
        // `wx` never follows or replaces an existing path.
        Effect.andThen(
          fileSystem.writeFile(partial, new TextEncoder().encode(value), {
            flag: "wx",
            mode: 0o600,
          }),
        ),
        // The sweep deletes by this time, so moving a value never gives it another 24 hours.
        Effect.andThen(fileSystem.utimes(partial, saved, saved)),
        Effect.andThen(fileSystem.rename(partial, file)),
        Effect.tapError(() => fileSystem.remove(partial, { force: true }).pipe(Effect.ignore)),
        Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
      );
      return yield* removeStored;
    });

  const moveToRef = (ref: SecretRef, projectId: ProjectId, savedAt: number) =>
    Effect.gen(function* () {
      const file = fileFor(ref);
      if (file === undefined || (yield* lstatValue(file)) === undefined) return ref;
      const value = readRegularFile(file, SECRET_FILE_MAX_BYTES);
      if (value === null) return yield* new SecretRequestError({ reason: "read_failed" });
      yield* storeValue(ref, { projectId, value, savedAt });
      // A ref whose file stayed behind could be used and then minted again from it.
      yield* fileSystem.remove(file).pipe(
        Effect.tapError(() => removed(store.remove(storeName(ref)))),
        Effect.mapError((cause) => new SecretRequestError({ reason: "consume_failed", cause })),
      );
      return ref;
    });

  const collect: SecretRequests["Service"]["collect"] = (input) =>
    Effect.gen(function* () {
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemIds: [TurnItemId.make(input.turnItemId)],
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
      const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      // An API key stays in the vault: its value never leaves by this door.
      if (
        item?.type !== "secret_request" ||
        item.secretStatus !== "saved" ||
        item.apiKey !== undefined
      ) {
        return yield* new SecretRequestError({ reason: "not_found" });
      }
      const refs = refsFor(input.threadId, item);
      const { projectId } = records.thread;
      // Every saved card has this time. Without it nothing bounds a file's age, so it counts as old.
      const answeredAt = item.completedAt ? DateTime.toEpochMillis(item.completedAt) : 0;
      return yield* Effect.gen(function* () {
        // Every part first: one that is gone must not leave the others half moved.
        const savedAt = yield* Effect.forEach(refs, (ref) =>
          requireLive(ref, projectId, answeredAt),
        );
        if (input.delivery === "secretRef")
          return {
            refs: yield* Effect.forEach(refs, (ref, part) =>
              moveToRef(ref, projectId, savedAt[part]!),
            ),
          };
        const files = yield* Effect.forEach(refs, (ref) => moveToFile(ref, projectId));
        return { files, deletedAt: deletionTime(Math.min(...savedAt)) };
      }).pipe(
        Effect.uninterruptible,
        consumeLock.withPermits(1),
        Effect.catchIf(
          (error) => error.reason === "ref_unavailable" || error.reason === "ref_expired",
          () => Effect.fail(new SecretRequestError({ reason: "value_gone" })),
        ),
      );
    }).pipe(Effect.withSpan("SecretRequests.collect"));

  /**
   * Sweeps each entry on its own, so one that fails never keeps the rest on disk, and never while
   * an answer or a move is writing it. Returns how many went.
   */
  const sweepEach = (
    names: ReadonlyArray<string>,
    sweepOne: (name: string) => Effect.Effect<boolean, { readonly _tag: string }>,
  ) =>
    Effect.forEach(names, (name) =>
      sweepOne(name).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not sweep a secret request value", {
            errorTag: error._tag,
          }).pipe(Effect.as(false)),
        ),
        consumeLock.withPermits(1),
      ),
    ).pipe(Effect.map((swept) => swept.filter(Boolean).length));

  /**
   * Drops values nobody used before they expired, so an agent that never
   * consumed its ref does not leave the user's secret on disk.
   */
  const sweepExpired = Effect.gen(function* () {
    const { directory } = store;
    if (directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    const swept = yield* sweepEach(names, (name) =>
      Effect.gen(function* () {
        const stored = yield* lstatStored(name).pipe(
          Effect.andThen(store.get(name)),
          // One failed read says nothing about the value, so its file's own age decides.
          Effect.catch(() =>
            lstat(path.join(directory, `${name}.bin`)).pipe(
              Effect.map((info) =>
                info?.isFile() && now - fileTime(info) <= SECRET_REF_TTL_MS
                  ? undefined
                  : Option.none(),
              ),
            ),
          ),
        );
        if (stored === undefined) return false;
        const decoded = Option.flatMap(stored, (bytes) =>
          decodeStored(new TextDecoder().decode(bytes)),
        );
        if (Option.isSome(decoded) && now - decoded.value.savedAt <= SECRET_REF_TTL_MS)
          return false;
        yield* store.remove(name);
        return true;
      }),
    );
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": swept });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );
  /** Shell files follow the same 24-hour limit; anything else under such a name goes at once. */
  const sweepExpiredFiles = (directory: string | undefined, pattern: RegExp) =>
    Effect.gen(function* () {
      if (directory === undefined || !(yield* fileSystem.exists(directory))) return;
      const now = yield* Clock.currentTimeMillis;
      const names = (yield* fileSystem.readDirectory(directory)).filter((name) =>
        pattern.test(name),
      );
      const swept = yield* sweepEach(names, (name) =>
        Effect.gen(function* () {
          const file = path.join(directory, name);
          const info = yield* lstat(file);
          if (info === undefined || (info.isFile() && now - fileTime(info) <= SECRET_REF_TTL_MS))
            return false;
          yield* fileSystem.remove(file, { force: true });
          return true;
        }),
      );
      yield* Effect.annotateCurrentSpan({ "secret_request.expired_files_removed": swept });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not sweep expired secret files", cause),
      ),
      Effect.withSpan("SecretRequests.sweepExpiredFiles"),
    );
  const sweep = sweepExpired.pipe(
    Effect.andThen(sweepExpiredFiles(filesDir, FILE_NAME_PATTERN)),
    Effect.andThen(sweepExpiredFiles(store.directory, STORE_LEFTOVER_PATTERN)),
  );
  // Once at startup, then hourly; a value lingers at most an hour past expiry.
  yield* sweep;
  yield* sweep.pipe(
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.delay("1 hour"),
    Effect.forkScoped,
  );

  return SecretRequests.of({
    answer,
    collect,
    consume,
    manageApiKeys: apiKeys.manage,
    ...(apiKeys.projectCommands ? { projectCommands: apiKeys.projectCommands } : {}),
  });
});

export const layer = Layer.effect(SecretRequests, make);
