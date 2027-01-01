import {
  ApiKeyError,
  ApiKeyMetadata,
  assignedProjectKey,
  MODAL_ID,
  ApiKeyName,
  projectProvider,
  requestedKeyProvider,
  type ApiKeyManageInput,
  type ApiKeyConnection,
  type ApiKeyPublicOptions,
  type ApiKeyScope,
  type ThreadId,
} from "@t3tools/contracts";
import {
  active,
  metadata,
  revised,
  sameConnectionSlot,
  sameDestination,
  StoredKey,
  VALID_KEY_ID,
  validateConnection,
  validEndpoint,
  type Peer,
  type Writer,
} from "./ApiKeyLedger.ts";
import { allowsKeyOrigin } from "./ApiKeyProvider.ts";
import { editModal } from "./ModalKeys.ts";
import {
  allowedProjectKey,
  assignProjectKey,
  lacksOnlyProvider,
  projectChoice,
  projectTarget,
  modalPartner,
} from "./ProjectKeys.ts";
import {
  addSavedApproval,
  chatKeys,
  invalidProject,
  keyChat,
  removeApprovals,
} from "./ProjectAccess.ts";
import { makeProjectCommands, type ProjectCommands } from "./ProjectCommands.ts";
import { makeToolGate, type ToolGate } from "./ToolGate.ts";
import { pinConnection } from "./ToolDestination.ts";
import { makeMirror, type Mirror } from "./ApiKeyMirror.ts";
import { replica } from "./ApiKeyReplica.ts";
import * as Clock from "effect/Clock";
import * as Equal from "effect/Equal";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as NodeOS from "node:os";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import {
  BrowserPeer,
  MacBrowserImports,
  browserPeerAccount,
  installedStateDir,
} from "@t3tools/shared/browserPeer";
import { localLeads, onChatPrivacyChange, privateToolChat } from "../bots/botsRuntime.ts";

import { makeProjectKeyUsage, type ProjectIdentity } from "./ProjectKeyUsage.ts";
export class ApiKeyStore extends Context.Service<
  ApiKeyStore,
  {
    /**
     * Private replication interface. Never registered as an RPC. Its `machine` is also how the
     * server knows that it is an installed computer, and which one.
     */
    readonly peer?: Peer;
    /** This computer has no second one: nothing is sent, waited for or said about another. */
    readonly alone?: true;
    readonly mirror?: Mirror;
    /** Wakes the card worker when sync commits a change or restores a missing value. */
    readonly awaitSyncChange?: Effect.Effect<void>;
    readonly browserPeer?: BrowserPeer;
    readonly browserImports?: MacBrowserImports;
    readonly gate?: ToolGate | undefined;
    readonly projectCommands?: ProjectCommands | undefined;
    readonly resolveTool?: (
      name: string,
      binding: ApiKeyConnection,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, ApiKeyError>;
    readonly propose?: (
      id: string,
      connection: Omit<ApiKeyConnection, "argsDigest" | "optionsDigest" | "resolved">,
      args: readonly string[],
      publicOptions?: ApiKeyPublicOptions,
    ) => Effect.Effect<ApiKeyConnection, ApiKeyError>;
    readonly manage: (
      input: ApiKeyManageInput,
    ) => Effect.Effect<ReadonlyArray<ApiKeyMetadata>, ApiKeyError>;
    readonly save: (input: {
      readonly name: string;
      /** The provider shown on the owner's request card. */
      readonly provider?: string | undefined;
      readonly label: string;
      readonly scope: ApiKeyScope;
      readonly threadId: ThreadId | null;
      readonly expectedId?: string | null;
      readonly assignment?: Pick<
        Extract<ApiKeyManageInput, { action: "add-project" }>,
        "projectKey" | "replaceId"
      >;
      readonly expiresAt: number | null;
      readonly value: Redacted.Redacted<string>;
      /** A request-bound save keeps previous credentials until finalize. */
      readonly requestId?: string;
    }) => Effect.Effect<ApiKeyMetadata, ApiKeyError>;
    /**
     * An all-chat key the owner picked on a secret card, with its value for that card's own copy.
     * `fits` decides on the key as it is now, not as the card listed it. Never return the value
     * to an agent or client.
     */
    readonly readSaved: (
      id: string,
      fits: (key: ApiKeyMetadata) => boolean,
    ) => Effect.Effect<
      { readonly key: ApiKeyMetadata; readonly value: Redacted.Redacted<string> },
      ApiKeyError
    >;
    /**
     * Lets one chat use a key the owner picked on its key card, under the name the chat asked for,
     * and gives the key its `provider` when the owner confirmed one. The value is not copied.
     * `use` is the name to prepare; `undo` takes back exactly what this call changed.
     */
    readonly allowSaved: (input: {
      readonly id: string;
      readonly thread: { readonly id: ThreadId; readonly title: string };
      readonly name: string;
      readonly provider?: string | undefined;
      readonly fits: (key: ApiKeyMetadata) => boolean;
      /** The card said that commands of the chat get the key itself too. */
      readonly itself?: boolean;
    }) => Effect.Effect<
      {
        readonly use: string;
        readonly label: string;
        readonly undo: Effect.Effect<void, ApiKeyError>;
      },
      ApiKeyError
    >;
    /**
     * Connects exactly what the owner allowed on a card, and for an address also this chat, which
     * is who asked to send there. With `forChat` the chat's commands get the key itself too.
     * `undo` puts back what was connected in its place.
     */
    readonly allowConnection: (input: {
      readonly id: string;
      readonly connection: ApiKeyConnection;
      readonly thread: { readonly id: ThreadId; readonly title: string };
      readonly forChat?: boolean;
    }) => Effect.Effect<{ readonly undo: Effect.Effect<void, ApiKeyError> }, ApiKeyError>;
    /** Whether this call made the key usable. False when an earlier one already had. */
    readonly finalize: (id: string) => Effect.Effect<boolean, ApiKeyError>;
    readonly list: (
      threadId?: ThreadId,
      options?: { readonly includeShared?: boolean },
    ) => Effect.Effect<ReadonlyArray<ApiKeyMetadata>, ApiKeyError>;
    /** Verify the alias, current scope, vault entry and expiry without issuing a ticket. */
    readonly canUseProjectKey?: (
      name: string,
      id: string,
      threadId: ThreadId,
    ) => Effect.Effect<boolean, ApiKeyError>;
    readonly updateExpiry: (input: {
      readonly id: string;
      readonly expiresAt: number | null;
    }) => Effect.Effect<void, ApiKeyError>;
    readonly remove: (id: string) => Effect.Effect<void, ApiKeyError>;
    readonly sweep: Effect.Effect<void, ApiKeyError>;
    readonly prepare: (
      name: string,
      threadId: ThreadId,
      options?: {
        readonly includeShared?: boolean;
        readonly project?: ProjectIdentity | undefined;
        readonly expectedId?: string | undefined;
      },
    ) => Effect.Effect<string, ApiKeyError>;
    /**
     * A key saved for all sessions, for the server's own features. Never return
     * the value to an agent or client.
     */
    readonly shared: (
      name: string,
      options?: { readonly forProvider: boolean },
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, ApiKeyError>;
    /** `sshcode secret run` as an agent's shell can invoke it, even without `sshcode` on PATH. */
    readonly secretRunCommand: Effect.Effect<string>;
    /** The CLI receives a one-request, provider-bound loopback handle. */
    readonly exchange: (
      ticket: string,
    ) => Effect.Effect<
      { readonly name: string; readonly base: string; readonly token: string },
      ApiKeyError
    >;
    /** Internal validation only. Never serialize its result. */
    readonly redeem: (
      ticket: string,
      allowed?: (threadId: ThreadId) => boolean,
    ) => Effect.Effect<
      {
        readonly name: string;
        readonly value: Redacted.Redacted<string>;
        readonly item: ApiKeyMetadata;
        readonly threadId: ThreadId;
        readonly until: number;
        readonly partnerId?: string | undefined;
        readonly includeShared: boolean;
        readonly project?: ProjectIdentity | undefined;
      },
      ApiKeyError
    >;
  }
>()("t3/secrets/ApiKeyStore") {}

const isApiKeyName = Schema.is(ApiKeyName);
/** An id this store made. A key asked for on a card has the id of its card. */
const OWN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Pre-upgrade metadata consumed only during a rolling upgrade. The remote host removes
 * these files when it has committed the authenticated handoff.
 */
export const COPIED_API_KEYS_SECRET = "mac-api-keys";
/**
 * Secret-store name of a copied key's value; the Mac sends it with the value. The expiry is part
 * of it, so the sweep of an expired copy never deletes the value a newer copy wrote for the same
 * key with a later expiry.
 */
export const copiedApiKeySecretName = (item: Pick<ApiKeyMetadata, "id" | "expiresAt">) =>
  `mac-api-key-${Buffer.from(item.id, "utf8").toString("base64url")}-${item.expiresAt === null ? "never" : String(item.expiresAt)}`;
/** A value is at most 16,384 characters (`save`), each up to 4 bytes of UTF-8. */
const COPIED_VALUE_MAX_BYTES = 4 * 16_384;
/** Far above 1,000 keys' metadata. */
const COPIED_LIST_MAX_BYTES = 1024 * 1024;

const make = (machine?: Writer, alone = false) =>
  Effect.gen(function* () {
    // Only changes that travel to a second computer are counted and kept after a delete. A
    // computer by itself writes plain rows, as every earlier version did, so going back to one
    // loses no key.
    const writer = alone ? undefined : machine;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const crypto = yield* Crypto.Crypto;
    const vault = yield* ApiKeyVault.ApiKeyVault;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const lock = yield* Semaphore.make(1);
    const gate = makeToolGate();
    const metadataPath = path.join(config.stateDir, "sshcode-api-keys.json");
    const usage = makeProjectKeyUsage(
      path.join(config.stateDir, "project-key-usage.json"),
      machine,
    );
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ApiKeyMetadata)));
    const stored = Schema.fromJsonString(Schema.Array(StoredKey));
    const decodeStored = Schema.decodeUnknownEffect(stored);
    const encode = Schema.encodeEffect(stored);
    const storageError = () => new ApiKeyError({ reason: "storage" });
    const load = fs.readFileString(metadataPath).pipe(
      Effect.catch((error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("[]") : Effect.fail(storageError()),
      ),
      Effect.flatMap(decodeStored),
      Effect.mapError(storageError),
    );
    const persist = (items: ReadonlyArray<StoredKey>) =>
      Effect.gen(function* () {
        const text = yield* encode(items).pipe(Effect.mapError(storageError));
        const random = yield* crypto.randomUUIDv4().pipe(Effect.mapError(storageError));
        const temporaryPath = `${metadataPath}.${random}.tmp`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(temporaryPath, { flag: "wx", mode: 0o600 });
            yield* file.writeAll(new TextEncoder().encode(text));
            yield* file.sync;
          }),
        ).pipe(
          Effect.andThen(fs.rename(temporaryPath, metadataPath)),
          Effect.tap(() => Effect.sync(() => gate.changed(items.filter(active)))),
          Effect.onError(() => fs.remove(temporaryPath).pipe(Effect.ignore)),
          Effect.mapError(storageError),
        );
      });
    const expired = (item: ApiKeyMetadata, now: number) =>
      item.expiresAt !== null && item.expiresAt <= now;
    /**
     * The value of a key the list names. When the vault shows none it is locked, refused or has
     * lost it. That is not "no such key", which would have agents ask for a key that is saved.
     */
    const listedValue = (id: string) =>
      vault
        .get(id)
        .pipe(
          Effect.flatMap((value) =>
            value === undefined ? Effect.fail(storageError()) : Effect.succeed(value),
          ),
        );
    const textDecoder = new TextDecoder("utf-8", { fatal: true });
    /**
     * Keys copied from the Mac: read on each use, so a new copy reaches agents at once. The Mac
     * owns them (its Settings change them), so they are never written here. Read like a value
     * (an owner-only regular file, size-capped). A missing or unreadable list counts as none and
     * never hides this server's own keys.
     */
    const loadCopied: Effect.Effect<ReadonlyArray<ApiKeyMetadata>> =
      machine === "Mac"
        ? Effect.succeed([])
        : secrets.get(COPIED_API_KEYS_SECRET, { privateMaxBytes: COPIED_LIST_MAX_BYTES }).pipe(
            Effect.flatMap((bytes) =>
              Option.isNone(bytes)
                ? Effect.succeed([])
                : Effect.try(() => textDecoder.decode(bytes.value)).pipe(Effect.flatMap(decode)),
            ),
            Effect.map((items) =>
              items.flatMap((item): ApiKeyMetadata[] =>
                item.scope === "all" && item.threadId === null && VALID_KEY_ID.test(item.id)
                  ? [
                      {
                        id: item.id,
                        name: item.name,
                        label: item.label,
                        scope: "all",
                        threadId: null,
                        createdAt: item.createdAt,
                        expiresAt: item.expiresAt,
                      },
                    ]
                  : [],
              ),
            ),
            Effect.catch(() =>
              Effect.logWarning("Could not read API keys copied from the Mac").pipe(Effect.as([])),
            ),
          );
    const liveCopied = Effect.gen(function* () {
      const legacy = yield* loadCopied;
      if (!legacy.length) return [];
      const now = yield* Clock.currentTimeMillis;
      const owned = machine
        ? new Set((yield* load).filter((x) => x.revision).map((x) => x.name))
        : undefined;
      return legacy.filter((item) => !expired(item, now) && !owned?.has(item.name));
    });
    /** A copied key's value, only from an owner-only file in the secret store. */
    const copiedValue = (item: ApiKeyMetadata) =>
      secrets.get(copiedApiKeySecretName(item), { privateMaxBytes: COPIED_VALUE_MAX_BYTES }).pipe(
        Effect.mapError(storageError),
        Effect.flatMap((bytes) => {
          if (Option.isNone(bytes)) return Effect.succeed(undefined);
          return Effect.try({
            try: () => {
              const raw = textDecoder.decode(bytes.value);
              if (!raw.trim() || raw.includes("\0") || raw.length > 16_384) throw new Error();
              return Redacted.make(raw);
            },
            catch: storageError,
          });
        }),
      );
    /** Values of copied keys past their expiry leave the disk even while the Mac is away. */
    const sweepCopied = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const item of yield* loadCopied)
        if (expired(item, now))
          yield* secrets.remove(copiedApiKeySecretName(item)).pipe(Effect.mapError(storageError));
    });
    const validateExpiry = (expiresAt: number | null) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          expiresAt === null || (Number.isFinite(expiresAt) && expiresAt > now)
            ? Effect.void
            : Effect.fail(new ApiKeyError({ reason: "invalid_expiry" })),
        ),
      );
    const finish = (items: readonly StoredKey[]) =>
      Effect.gen(function* () {
        if (!items.some((item) => item.retired?.length)) return items;
        const cleaned: StoredKey[] = [];
        for (const item of items) {
          for (const id of item.retired ?? []) {
            if (!items.some((other) => other.id === id && active(other))) yield* vault.remove(id);
          }
          const { retired: _, ...rest } = item;
          cleaned.push(rest);
        }
        yield* persist(cleaned);
        return cleaned;
      });
    let told = false;
    /**
     * Every use of a key sweeps first, so an old one that cannot be cleared away right now must not
     * stand in the way of the others. It stays noted, as `kept` says, for the next sweep.
     */
    const orLater = <A>(cleanup: Effect.Effect<A, ApiKeyError>, kept: A) =>
      cleanup.pipe(
        Effect.catch(() =>
          Effect.suspend(() => {
            if (told) return Effect.void;
            told = true;
            return Effect.logWarning("Could not clear away an old API key; trying again later");
          }).pipe(Effect.as(kept)),
        ),
      );
    /** A replaced value is no longer anyone's key, so it can wait in `retired`. */
    const finishOrLater = (items: readonly StoredKey[]) => orLater(finish(items), items);
    const discard = (item: StoredKey, now: number) =>
      Effect.gen(function* () {
        if (writer && item.revision) {
          if (item.revision.deleted) return item;
          if (machine === "Remote" && item.macManaged) {
            for (const id of [...(item.retired ?? []), item.id]) yield* vault.remove(id);
            return undefined;
          }
          return {
            ...revised(item, writer, now, true),
            retired: [...(item.retired ?? []), item.id],
          };
        }
        for (const id of [...(item.retired ?? []), item.id]) yield* vault.remove(id);
        return undefined;
      });
    /** The values that go once these rows are replaced, with those still waiting from before. */
    const replacedValues = (rows: readonly StoredKey[]) =>
      rows.flatMap((row) => [...(row.retired ?? []), ...(active(row) ? [row.id] : [])]);
    const sweepUnlocked = Effect.gen(function* () {
      const items = yield* load;
      const now = yield* Clock.currentTimeMillis;
      const live: StoredKey[] = [];
      let dirty = false;
      for (const item of items) {
        if (
          expired(item, now) ||
          // A card's key waits for its card. Any other save starts and ends under the lock held
          // here, so one that is unfinished now failed or was cut off, and must not keep its name.
          (item.staged &&
            ((!item.fromCard && OWN_ID.test(item.id)) || now - item.createdAt >= 86400000))
        ) {
          // Unfinished again, and in no chat, it is no one's key while its value waits to go.
          const ended = { ...item, staged: true as const, scope: "chat" as const, threadId: null };
          // Derive the tombstone timestamp from the persisted record so a full disk cannot cause
          // repeated sweeps to emit different revision timestamps for the same version vector.
          const endedAt =
            item.expiresAt !== null && item.expiresAt <= now
              ? Math.max(0, Math.floor(item.expiresAt), item.revision?.at ?? 0)
              : Math.max(0, Math.floor(item.createdAt) + 86400000, item.revision?.at ?? 0);
          const marker = yield* orLater(discard(item, endedAt), ended);
          if (marker) live.push(marker);
          dirty ||= !Equal.equals(marker, item);
        } else if (writer === "Mac" && item.scope === "all" && !item.revision && !item.staged) {
          // Legacy copies remain managed on the Mac. The selected key
          // joins two-way sync and retains its existing expiry.
          live.push(
            revised(
              item.name === "GEMINI_API_KEY_AUTO" ? item : { ...item, macManaged: true },
              writer,
              Math.max(0, Math.floor(item.createdAt)),
            ),
          );
          dirty = true;
        } else live.push(item);
      }
      // A full disk takes no new list. What ended is left out here, and the next sweep tries again.
      if (dirty) {
        const persisted = yield* orLater(persist(live).pipe(Effect.as(true)), false);
        // Revoke active ToolGate streams, leases, and handles even when the list cannot be written.
        if (!persisted) gate.changed(live.filter(active));
      }
      return yield* finishOrLater(live);
    });
    const removeUnlocked = (id: string) =>
      Effect.gen(function* () {
        const items = yield* sweepUnlocked;
        const item = items.find((row) => row.id === id);
        if (machine === "Remote" && item?.macManaged)
          return yield* new ApiKeyError({ reason: "owner_required" });
        if (!item || item.revision?.deleted) return;
        const marker = yield* discard(item, yield* Clock.currentTimeMillis);
        const next = items.filter((row) => row !== item);
        if (marker) next.push(marker);
        yield* persist(next);
        // Gone for everyone now. A value the vault does not delete yet goes with a later sweep.
        yield* finishOrLater(next);
      });
    const finalizeUnlocked = (id: string) =>
      Effect.gen(function* () {
        const items = yield* finishOrLater(yield* load);
        const now = yield* Clock.currentTimeMillis;
        const item = items.find((candidate) => candidate.id === id);
        if (
          item === undefined ||
          item.revision?.deleted ||
          expired(item, now) ||
          (item.scope === "chat" && item.threadId === null) ||
          (item.staged && now - item.createdAt >= 86400000)
        )
          return yield* new ApiKeyError({ reason: "unavailable" });
        yield* listedValue(id);
        const finalNow = yield* Clock.currentTimeMillis;
        if (expired(item, finalNow)) return yield* new ApiKeyError({ reason: "unavailable" });
        const previous = items.filter(
          (old) =>
            old.id !== id &&
            old.name === item.name &&
            old.scope === item.scope &&
            old.threadId === item.threadId &&
            !old.staged,
        );
        if (machine && item.scope === "all") {
          // A repeated answer: the key is in use already.
          if (item.revision || !item.staged) return false;
          if (machine === "Remote" && previous.some((row) => row.macManaged))
            return yield* new ApiKeyError({ reason: "owner_required" });
          const prior = previous[0];
          const livePrior = prior && active(prior) && !expired(prior, finalNow) ? prior : undefined;
          // A replacement from Settings keeps the provider, as it keeps connections,
          // only while the replaced key is still live and unexpired.
          const provider = item.provider ?? livePrior?.provider;
          const kept = provider === undefined ? {} : { provider };
          // A provider named on the request card can narrow where a custom-named
          // key may go. Keep only the connections and default it still allows.
          const connections = livePrior?.connections?.filter((c) =>
            validateConnection(c, { name: item.name, provider }),
          );
          const projectKey =
            livePrior?.projectKey &&
            !allowedProjectKey({ ...item, ...kept, connections }, livePrior.projectKey)
              ? undefined
              : livePrior?.projectKey;
          const projectPermissions =
            livePrior &&
            !livePrior.projectKey?.pairId &&
            sameDestination(livePrior, { provider, projectKey, connections })
              ? livePrior.projectPermissions
              : undefined;
          // A previously local Remote entry remains local when rotated.
          const accepted =
            !writer || (machine === "Remote" && prior && !prior.revision)
              ? {
                  ...metadata(item),
                  ...kept,
                  connections,
                  projectKey,
                  projectPermissions,
                }
              : revised(
                  {
                    ...item,
                    ...kept,
                    revision: prior?.revision,
                    connections,
                    projectKey,
                    projectPermissions,
                    ...(prior?.macManaged ? { macManaged: true as const } : {}),
                  },
                  machine,
                  finalNow,
                );
          const next = [
            ...items.filter((row) => row !== item && !previous.includes(row)),
            { ...accepted, retired: replacedValues(previous) },
          ];
          yield* persist(next);
          yield* finishOrLater(next);
        } else {
          // One write swaps the keys, so a failure never leaves the old one in front.
          const { staged: _, fromCard: __, ...usable } = item;
          const next = [
            ...items.filter((row) => row !== item && !previous.includes(row)),
            { ...usable, retired: replacedValues(previous) },
          ];
          yield* persist(next);
          yield* finishOrLater(next);
        }
        return !!item.staged;
      });
    const propose: NonNullable<ApiKeyStore["Service"]["propose"]> = (
      id,
      proposal,
      args,
      publicOptions,
    ) =>
      Effect.gen(function* () {
        const rows = yield* sweepUnlocked;
        const row = rows.find((item) => active(item) && item.id === id && item.scope === "all");
        const refuse = (detail?: string) =>
          new ApiKeyError({ reason: "invalid_connection", ...(detail ? { detail } : {}) });
        // The server marks custom origins. An agent cannot activate or
        // suppress this warning. The exact proposal is shown to the owner.
        const { providerProxy: _, ...cleanProposal } = proposal;
        // A project default names a custom-named key's issuer, as a standard name does.
        const projectOrigin = row?.projectKey && projectProvider(row.projectKey)?.origin;
        const custom =
          row &&
          cleanProposal.target.startsWith("https:") &&
          (!allowsKeyOrigin(row, cleanProposal.target) ||
            (cleanProposal.kind === "api" &&
              row.projectKey &&
              URL.parse(cleanProposal.target)?.origin !==
                (projectOrigin && new URL(projectOrigin).origin)));
        const { target, device } = cleanProposal;
        if (!machine)
          return yield* refuse(
            "Saved keys can't be connected to one tool here. Pass the name without connect.",
          );
        const url = target.startsWith("https:") ? URL.parse(target) : null;
        const base = url && `${url.origin}${url.pathname}`;
        if (base && !validEndpoint(target) && validEndpoint(base))
          return yield* refuse(`Pass target as ${base}.`);
        if (!base && !target.startsWith("/"))
          return yield* refuse(`Pass target as an absolute path or HTTPS address, not ${target}.`);
        if (row?.macManaged && machine === "Remote")
          return yield* refuse("The Mac manages this key. Ask from a chat there.");
        if (row && (alone || !row.revision) && device !== machine)
          return yield* refuse(
            alone
              ? "This key is on this computer. Leave device out."
              : `This key is only on ${machine}. Pass device "${machine}".`,
          );
        // Only the computer that runs it can say where a path leads.
        const real =
          device === machine && target.startsWith("/")
            ? yield* fs
                .realPath(target)
                .pipe(Effect.mapError(() => refuse(`There is no program at ${target}.`)))
            : target;
        const connection = pinConnection(
          custom ? { ...cleanProposal, providerProxy: true } : cleanProposal,
          args,
          publicOptions,
          real,
        );
        if (
          !row ||
          !connection ||
          !validateConnection(connection, row) ||
          (connection.kind === "harness" && !!assignedProjectKey(row)) ||
          (connection.kind === "api" && !!row.projectKey?.pairId)
        )
          return yield* refuse();
        if (takenSlot(rows, row, connection))
          return yield* refuse(
            `Another saved key is connected as ${connection.tool}. Pass another tool name.`,
          );
        return connection;
      }).pipe(lock.withPermits(1));
    /** A program gets one key per variable, so another key's connection there has to go first. */
    const takenSlot = (rows: readonly StoredKey[], own: StoredKey, binding: ApiKeyConnection) =>
      binding.kind !== "api" &&
      rows.some(
        (row) =>
          row !== own &&
          active(row) &&
          row.connections?.some((c) => sameConnectionSlot(c, binding)),
      );
    const connect = (id: string, binding: ApiKeyConnection, add: boolean) =>
      Effect.gen(function* () {
        const items = yield* sweepUnlocked;
        const item = items.find((row) => row.id === id && active(row));
        if (!item) return yield* new ApiKeyError({ reason: "unavailable" });
        if (
          item.scope !== "all" ||
          (item.macManaged && machine === "Remote") ||
          (!item.revision && binding.device !== machine) ||
          (add && binding.kind === "harness" && !!assignedProjectKey(item)) ||
          (add && binding.kind === "api" && !!item.projectKey?.pairId) ||
          !validateConnection(binding, item)
        )
          return yield* new ApiKeyError({ reason: "invalid_connection" });
        const matches = (c: ApiKeyConnection) => sameConnectionSlot(c, binding);
        if (add && takenSlot(items, item, binding))
          return yield* new ApiKeyError({ reason: "invalid_connection" });
        const existing = item.connections ?? [];
        const connections = existing.filter((c) => !matches(c));
        const replaced = existing.filter(matches);
        // Nothing changes, so nobody's approval to send there ends either.
        if (add ? replaced.some((c) => Equal.equals(c, binding)) : !replaced.length)
          return replaced;
        if (add) connections.push(binding);
        if (connections.length > 256)
          return yield* new ApiKeyError({ reason: "invalid_connection" });
        const updated = {
          ...item,
          connections,
          // Choosing or removing an API proxy changes the approved recipient.
          ...(binding.kind === "api" ? { projectPermissions: undefined } : {}),
        };
        // A project default stays usable here and on the other computer.
        if (
          add &&
          binding.kind === "api" &&
          item.projectKey &&
          !allowedProjectKey(updated, item.projectKey)
        )
          return yield* new ApiKeyError({ reason: "invalid_connection" });
        const next =
          item.revision && writer
            ? revised(updated, writer, yield* Clock.currentTimeMillis)
            : updated;
        yield* persist(items.map((row) => (row === item ? next : row)));
        return replaced;
      }).pipe(lock.withPermits(1));
    /** A remote computer marks the Mac's keys, so a card and the check of its answer read the same row. */
    const macCopy = (item: ApiKeyMetadata) =>
      item.macManaged && machine === "Remote" ? { originalMacCopy: true as const } : {};
    /** A chat finds its own keys and those of the chats it is a subagent of on this computer. */
    const visible = (item: ApiKeyMetadata, threadId: ThreadId, includeShared = true) =>
      (includeShared && item.scope === "all") ||
      item.threadId === threadId ||
      (item.scope === "chat" &&
        item.threadId !== null &&
        localLeads(threadId).includes(item.threadId));
    /** As `visible`, and a nearer chat's key hides a lead's key of the same name. */
    const seenBy = <T extends ApiKeyMetadata>(
      rows: readonly T[],
      threadId: ThreadId,
      includeShared = true,
    ) =>
      chatKeys(rows, threadId, localLeads(threadId)).filter(
        (item) => includeShared || item.scope !== "all",
      );
    const find = (name: string, threadId: ThreadId, includeShared = true) =>
      Effect.gen(function* () {
        const own = seenBy((yield* sweepUnlocked).filter(active), threadId, includeShared);
        const copies = includeShared
          ? (yield* liveCopied)
              .filter((item) => item.name === name)
              .map((row) => ({ ...row, originalMacCopy: true as const }))
          : [];
        const item = projectChoice([...own, ...copies], name);
        if (item === undefined) return yield* new ApiKeyError({ reason: "unavailable" });
        const copied = item.originalMacCopy === true;
        const value = copied ? yield* copiedValue(item) : yield* listedValue(item.id);
        if (value === undefined) return yield* new ApiKeyError({ reason: "unavailable" });
        // Unlocking the credential vault may have taken past the deadline.
        if (expired(item, yield* Clock.currentTimeMillis)) {
          if (!copied) yield* removeUnlocked(item.id);
          return yield* new ApiKeyError({ reason: "unavailable" });
        }
        const partner = item.projectKey?.pairId ? modalPartner(own, item) : undefined;
        const second = partner ? yield* listedValue(partner.id) : undefined;
        if (
          item.projectKey?.pairId &&
          (!partner ||
            expired(partner, yield* Clock.currentTimeMillis) ||
            expired(item, yield* Clock.currentTimeMillis))
        )
          return yield* new ApiKeyError({ reason: "unavailable" });
        return { item, value, second, partnerId: partner?.id };
      });
    // Tickets are deliberately memory-only, bound to a key id and the authenticated MCP thread.
    const tickets = new Map<
      string,
      {
        id: string;
        name: string;
        threadId: ThreadId;
        includeShared: boolean;
        expiresAt: number;
        project: ProjectIdentity | undefined;
        binding: ApiKeyMetadata["projectKey"];
        partnerId: string | undefined;
        target: string | undefined;
      }
    >();
    // Tickets redeemed in the last few minutes, so a second use says so plainly.
    const spent = new Map<string, number>();
    const SPENT_KEEP_MS = 10 * 60_000;
    const sweep = sweepUnlocked.pipe(
      Effect.andThen(sweepCopied),
      Effect.asVoid,
      lock.withPermits(1),
    );
    const changes = yield* Queue.sliding<void>(1);
    const peer: Peer | undefined = !machine
      ? undefined
      : writer
        ? replica({
            machine,
            lock,
            sweep: sweepUnlocked,
            vault,
            persist,
            finish: finishOrLater,
            changed: Queue.offer(changes, undefined).pipe(Effect.asVoid),
          })
        : // Nothing to send, and nothing is taken in.
          {
            machine,
            index: Effect.succeed([]),
            snapshot: Effect.succeed([]),
            receive: () => Effect.fail(new ApiKeyError({ reason: "owner_required" })),
            confirm: () => Effect.fail(new ApiKeyError({ reason: "owner_required" })),
          };
    // Retire the raw pre-upgrade files only after an authenticated packet
    // has committed here. A locally owned name wins a collision. It cannot
    // acknowledge a different id, but its hidden legacy file can still go.
    const retirePrevious = (incoming: readonly import("./ApiKeyLedger.ts").Change[]) =>
      Effect.gen(function* () {
        const legacy = yield* loadCopied;
        if (!legacy.length) return;
        const committed = yield* sweepUnlocked;
        const now = yield* Clock.currentTimeMillis;
        const rowCovered = (row: ApiKeyMetadata) =>
          expired(row, now) ||
          (incoming.some(({ item }) => item.name === row.name) &&
            (committed.some(
              (local) =>
                local.name === row.name &&
                local.scope === "all" &&
                !local.staged &&
                (active(local) || local.revision?.deleted),
            ) ||
              incoming.some(({ item }) => item.name === row.name && expired(item, now))));
        let allCovered = true;
        for (const row of legacy) {
          if (rowCovered(row))
            yield* secrets.remove(copiedApiKeySecretName(row)).pipe(Effect.mapError(storageError));
          else allCovered = false;
        }
        if (allCovered)
          yield* secrets.remove(COPIED_API_KEYS_SECRET).pipe(Effect.mapError(storageError));
      }).pipe(lock.withPermits(1));
    const stopPrivacyWatch = onChatPrivacyChange(() => {
      for (const [token, ticket] of tickets)
        if (!privateToolChat(ticket.threadId)) tickets.delete(token);
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stopPrivacyWatch();
        gate.close();
      }),
    );
    const launch = Effect.runPromiseWith(yield* Effect.context<never>());
    const loadBrowserKey = async () => {
      const key = await launch(vault.get(browserPeerAccount));
      return key ? Redacted.value(key) : undefined;
    };
    const projectCommands = machine
      ? makeProjectCommands({
          machine,
          alone,
          lock,
          sweep: sweepUnlocked,
          persist,
          gate,
          vault,
          usage,
          run: launch,
        })
      : undefined;
    const store: ApiKeyStore["Service"] = ApiKeyStore.of({
      ...(projectCommands ? { projectCommands } : {}),
      ...(writer === "Remote"
        ? { browserPeer: new BrowserPeer(config.stateDir, writer, loadBrowserKey) }
        : writer === "Mac"
          ? { browserImports: new MacBrowserImports(config.stateDir, loadBrowserKey) }
          : {}),
      ...(peer ? { peer } : {}),
      ...(peer && writer
        ? {
            awaitSyncChange: Queue.take(changes),
            mirror: makeMirror(peer, vault, secrets, crypto, retirePrevious),
          }
        : {}),
      ...(machine && !writer ? { alone: true as const } : {}),
      gate,
      resolveTool: (name, binding) =>
        Effect.gen(function* () {
          if (!machine || binding.device !== machine || !validateConnection(binding, name)) return;
          const row = (yield* sweepUnlocked).find(
            (item) =>
              active(item) &&
              item.scope === "all" &&
              item.name === name &&
              item.connections?.some(
                (c) =>
                  c.kind === binding.kind &&
                  c.tool === binding.tool &&
                  c.variable === binding.variable &&
                  c.device === binding.device &&
                  c.target === binding.target &&
                  c.resolved === binding.resolved &&
                  c.argsDigest === binding.argsDigest &&
                  c.optionsDigest === binding.optionsDigest &&
                  c.delivery === binding.delivery &&
                  c.fileTemplate === binding.fileTemplate &&
                  c.providerProxy === binding.providerProxy &&
                  c.baseVariable === binding.baseVariable,
              ),
          );
          if (!row) return;
          const value = yield* vault.get(row.id);
          if (expired(row, yield* Clock.currentTimeMillis)) {
            yield* removeUnlocked(row.id);
            return undefined;
          }
          return value;
        }).pipe(lock.withPermits(1)),
      propose,
      manage: (input) =>
        Effect.gen(function* () {
          if (input.action === "revoke-project") {
            if (!projectCommands) return yield* new ApiKeyError({ reason: "invalid_project" });
            yield* projectCommands.revoke(input.approvalId);
          }
          if (input.action === "modal-default") {
            yield* Effect.gen(function* () {
              const rows = yield* sweepUnlocked;
              yield* editModal(input, {
                rows,
                machine: writer,
                vault,
                persist,
                uuid: crypto.randomUUIDv4().pipe(Effect.mapError(storageError)),
              });
            }).pipe(lock.withPermits(1));
          }
          if (input.action === "assign")
            yield* Effect.gen(function* () {
              const rows = yield* sweepUnlocked;
              if (input.expiry) yield* validateExpiry(input.expiry.expiresAt);
              const next = assignProjectKey(rows, input, writer, yield* Clock.currentTimeMillis);
              if (!next) return yield* new ApiKeyError({ reason: "invalid_project" });
              yield* persist(next);
            }).pipe(lock.withPermits(1));
          if (input.action === "save" || input.action === "add-project")
            yield* store.save({
              name: input.name,
              label: input.name,
              value: input.secret,
              threadId: null,
              scope: "all",
              expiresAt: input.action === "add-project" ? input.expiresAt : null,
              ...(input.action === "add-project"
                ? {
                    expectedId: null,
                    assignment: { projectKey: input.projectKey, replaceId: input.replaceId },
                  }
                : { expectedId: input.replaceId }),
            });
          if (input.action === "connect" || input.action === "disconnect")
            yield* connect(input.id, input.connection, input.action === "connect");
          if (input.action === "update") yield* store.updateExpiry(input);
          if (input.action === "delete") yield* store.remove(input.id);
          const listed = yield* store.list();
          const own = yield* Effect.promise(() => usage.withUsage(listed));
          if (!writer)
            return alone
              ? own.map((item) => ({
                  ...item,
                  // Only a list two computers once shared has these.
                  devices: undefined,
                  macManaged: undefined,
                  alone: true as const,
                }))
              : own;
          const mirrored =
            machine === "Remote"
              ? (yield* liveCopied).filter(
                  (item) => !own.some((local) => local.scope === "all" && local.name === item.name),
                )
              : [];
          return [
            ...own.map((item) => ({
              ...item,
              storedOn: machine,
              ...macCopy(item),
            })),
            ...mirrored.map((item) => ({
              ...item,
              storedOn: machine,
              originalMacCopy: true as const,
            })),
          ];
        }),
      save: (input) =>
        Effect.gen(function* () {
          yield* validateExpiry(input.expiresAt);
          const raw = Redacted.value(input.value);
          const trimmedLabel = input.label.trim();
          if (
            !isApiKeyName(input.name) ||
            (input.provider !== undefined && !requestedKeyProvider(input.name, input.provider)) ||
            (input.scope === "chat" && input.threadId === null) ||
            (input.requestId !== undefined && !VALID_KEY_ID.test(input.requestId)) ||
            !trimmedLabel ||
            trimmedLabel.length > 512 ||
            !raw.trim() ||
            raw.includes("\0") ||
            raw.length > 16_384
          ) {
            return yield* new ApiKeyError({ reason: "invalid_key" });
          }
          const items = yield* sweepUnlocked;
          // Compare and replace under the store lock. The client cannot
          // select a chat key, widen its scope, or reset an existing expiry.
          const prior =
            input.expectedId === undefined
              ? undefined
              : items.find((row) => row.scope === "all" && row.name === input.name && active(row));
          if (
            input.expectedId !== undefined &&
            (input.scope !== "all" ||
              input.requestId !== undefined ||
              (prior?.id ?? null) !== input.expectedId ||
              items.some((row) => row.scope === "all" && row.name === input.name && row.staged) ||
              (!prior &&
                machine === "Remote" &&
                (yield* liveCopied).some((row) => row.name === input.name)))
          )
            return yield* new ApiKeyError({ reason: "unavailable" });
          const id =
            input.requestId ?? (yield* crypto.randomUUIDv4().pipe(Effect.mapError(storageError)));
          if (
            machine === "Remote" &&
            input.scope === "all" &&
            items.some((row) => row.macManaged && row.name === input.name && !row.staged)
          )
            return yield* new ApiKeyError({ reason: "owner_required" });
          const expectedThreadId = input.scope === "chat" ? input.threadId : null;
          const existing = items.find((item) => item.id === id);
          if (existing !== undefined) {
            if (
              existing.revision?.deleted ||
              existing.name !== input.name ||
              existing.provider !== input.provider ||
              existing.scope !== input.scope ||
              existing.threadId !== expectedThreadId
            )
              return yield* new ApiKeyError({ reason: "unavailable" });
            // A retry must finish the same save, never replace its value.
            if ((yield* vault.get(id)) === undefined) yield* vault.set(id, input.value);
            return metadata(existing);
          }
          const item: StoredKey = {
            // A key from a request card is usable only once the card is recorded as saved.
            ...(input.requestId !== undefined ||
            (input.scope === "all" && (machine || input.assignment))
              ? { staged: true as const }
              : {}),
            ...(input.requestId !== undefined ? { fromCard: true as const } : {}),
            id,
            name: input.name,
            ...(input.provider !== undefined ? { provider: input.provider } : {}),
            label: prior?.label ?? trimmedLabel,
            scope: input.scope,
            threadId: expectedThreadId,
            createdAt: yield* Clock.currentTimeMillis,
            expiresAt: prior ? prior.expiresAt : input.expiresAt,
          };
          let assigned: readonly StoredKey[] | undefined;
          if (input.assignment) {
            const { projectKey, replaceId } = input.assignment;
            if (
              input.expectedId !== null ||
              input.scope !== "all" ||
              input.requestId !== undefined ||
              input.name === raw ||
              projectKey.note?.includes(raw) ||
              projectKey.custom?.origin.includes(raw) ||
              projectKey.custom?.title.includes(raw) ||
              projectKey.account?.includes(raw)
            )
              return yield* new ApiKeyError({ reason: "invalid_project" });
            const tombstone = items.find(
              (row) => row.name === item.name && row.scope === "all" && row.revision?.deleted,
            );
            const fresh = {
              ...metadata(item),
              projectKey: null,
              // Without a second computer the deleted row only gives up its name.
              revision: writer && tombstone?.revision,
              retired: tombstone?.retired,
            };
            const next = writer ? revised(fresh, writer, item.createdAt) : fresh;
            assigned = assignProjectKey(
              [...items.filter((row) => row !== tombstone), next],
              { id, action: "assign", previous: null, projectKey, replaceId },
              writer,
              item.createdAt,
            );
            if (!assigned) return yield* new ApiKeyError({ reason: "invalid_project" });
          }
          // Metadata first means a crash can never leave an untracked credential behind. A window
          // that disconnects halfway does not stop it: the entry begun here would hold the name.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* persist([...items, item]);
              yield* vault
                .set(item.id, input.value)
                .pipe(Effect.tapError(() => persist(items).pipe(Effect.ignore)));
              // Expose the entry and change the default in a single metadata commit.
              if (assigned)
                yield* persist(assigned).pipe(
                  Effect.tapError(() =>
                    vault.remove(item.id).pipe(Effect.andThen(persist(items)), Effect.ignore),
                  ),
                );
              else if (input.requestId === undefined) yield* finalizeUnlocked(item.id);
            }),
          );
          return metadata(item);
        }).pipe(lock.withPermits(1)),
      finalize: (id) => finalizeUnlocked(id).pipe(lock.withPermits(1)),
      readSaved: (id, fits) =>
        Effect.gen(function* () {
          const unavailable = () => new ApiKeyError({ reason: "unavailable" });
          const row = (yield* sweepUnlocked).find(
            (candidate) => candidate.id === id && active(candidate) && candidate.scope === "all",
          );
          if (!row || !fits({ ...metadata(row), ...macCopy(row) })) return yield* unavailable();
          const value = yield* listedValue(id);
          // Unlocking the credential vault may have taken past the deadline.
          if (expired(row, yield* Clock.currentTimeMillis)) return yield* unavailable();
          return { key: metadata(row), value };
        }).pipe(lock.withPermits(1)),
      allowSaved: ({ id, thread, name, provider, fits, itself = false }) =>
        Effect.gen(function* () {
          const unavailable = () => new ApiKeyError({ reason: "unavailable" });
          const rows = yield* sweepUnlocked;
          const row = rows.find((r) => r.id === id && active(r) && visible(r, thread.id));
          if (!row || !fits({ ...metadata(row), ...macCopy(row) })) return yield* unavailable();
          yield* listedValue(id);
          if (provider !== undefined && !lacksOnlyProvider(row, provider, machine))
            return yield* unavailable();
          const now = yield* Clock.currentTimeMillis;
          if (expired(row, now)) return yield* unavailable();
          const withProvider = (value: string | undefined, at: number) => (r: StoredKey) => {
            if (r.id !== id || r.provider === value) return r;
            const next = { ...r, provider: value };
            return writer && r.revision ? revised(next, writer, at) : next;
          };
          const named = provider === undefined ? rows : rows.map(withProvider(provider, now));
          // Only an installed app or server asks for approvals, and a chat's own key needs none
          // for its address. With `itself` that key is recorded too: its commands get it.
          const approval = machine && row.scope === "all" ? machine : undefined;
          const records =
            approval ?? (itself && machine && privateToolChat(thread.id) ? machine : undefined);
          const approvalId = yield* crypto.randomUUIDv4().pipe(Effect.mapError(storageError));
          if (approval && !privateToolChat(thread.id)) return yield* invalidProject();
          const approved = !records
            ? named
            : yield* Effect.try({
                try: () =>
                  addSavedApproval(
                    named,
                    keyChat(records, thread.id, thread.title),
                    id,
                    records,
                    approvalId,
                    now,
                    approval ? name : row.name,
                    alone,
                    itself,
                    localLeads(thread.id),
                  ),
                catch: unavailable,
              });
          if (!approved && approval) return yield* unavailable();
          const next = approved ?? named;
          if (next.some((r, index) => r !== rows[index])) yield* persist(next);
          return {
            use: approval ? name : row.name,
            label: row.label,
            undo: Effect.gen(function* () {
              const current = yield* sweepUnlocked;
              const at = yield* Clock.currentTimeMillis;
              const without = records
                ? yield* Effect.try({
                    try: () => removeApprovals(current, records, approvalId, at, alone),
                    catch: unavailable,
                  })
                : current;
              const undone =
                provider === undefined
                  ? without
                  : without.map((r) =>
                      r.provider === provider ? withProvider(undefined, at)(r) : r,
                    );
              if (undone.some((r, index) => r !== current[index])) yield* persist(undone);
            }).pipe(lock.withPermits(1)),
          };
        }).pipe(lock.withPermits(1)),
      allowConnection: ({ id, connection, thread, forChat }) =>
        Effect.gen(function* () {
          if (!privateToolChat(thread.id)) return yield* invalidProject();
          const replaced = yield* connect(id, connection, true);
          // Without this the chat gets its usual access card next, so a failure is not the owner's.
          if (connection.kind === "api" && connection.device === machine && projectCommands)
            yield* projectCommands
              .approveSaved(keyChat(machine, thread.id, thread.title), id)
              .pipe(Effect.ignore);
          // The card said that the chat's commands get the key too. Without this they ask again.
          const approved =
            forChat &&
            projectCommands &&
            connection.kind === "command" &&
            connection.device === machine
              ? yield* projectCommands
                  .approveSaved(keyChat(machine, thread.id, thread.title), id, undefined, true)
                  .pipe(Effect.orElseSucceed(() => undefined))
              : undefined;
          const connected = !replaced.some((old) => Equal.equals(old, connection));
          return {
            undo: Effect.gen(function* () {
              if (approved) yield* approved.undo;
              if (!connected) return;
              // Taking an address away also ends every approval to send there.
              yield* connect(id, connection, false);
              for (const old of replaced) yield* connect(id, old, true);
            }),
          };
        }),
      // Settings (no thread) manage this server's own keys; a chat also sees the Mac's copies,
      // except one this server's own key of the same name hides (as `prepare` does).
      list: (threadId, options) =>
        Effect.gen(function* () {
          const items = yield* sweepUnlocked;
          if (threadId === undefined) return items.filter(active).map(metadata);
          const includeShared = options?.includeShared ?? true;
          const own = seenBy(items.filter(active), threadId, includeShared).map(metadata);
          if (!includeShared) return own;
          const names = new Set(own.map((item) => item.name));
          return [
            ...own,
            ...(yield* liveCopied)
              .filter((item) => !names.has(item.name))
              .map((item) => ({ ...item, originalMacCopy: true as const })),
          ];
        }).pipe(lock.withPermits(1)),
      canUseProjectKey: (name, id, threadId) =>
        find(name, threadId).pipe(
          Effect.map(
            ({ item }) =>
              item.id === id && !!assignedProjectKey(item) && !!projectTarget(item, machine),
          ),
          Effect.catchIf(
            (e) => e.reason === "unavailable",
            () => Effect.succeed(false),
          ),
          lock.withPermits(1),
        ),
      updateExpiry: (input) =>
        Effect.gen(function* () {
          yield* validateExpiry(input.expiresAt);
          const items = yield* sweepUnlocked;
          if (machine === "Remote" && items.some((item) => item.id === input.id && item.macManaged))
            return yield* new ApiKeyError({ reason: "owner_required" });
          if (!items.some((item) => item.id === input.id && active(item)))
            return yield* new ApiKeyError({ reason: "unavailable" });
          const now = yield* Clock.currentTimeMillis;
          yield* persist(
            items.map((item) => {
              if (item.id !== input.id || item.expiresAt === input.expiresAt) return item;
              const next = { ...item, expiresAt: input.expiresAt };
              return writer && item.revision ? revised(next, writer, now) : next;
            }),
          );
        }).pipe(lock.withPermits(1)),
      remove: (id) => removeUnlocked(id).pipe(lock.withPermits(1)),
      sweep,
      secretRunCommand: resolveHostCliCommand("secret run", true).pipe(
        Effect.map(({ command }) => command),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
      shared: (name, options) =>
        Effect.gen(function* () {
          const item = (yield* sweepUnlocked).find(
            (candidate) =>
              active(candidate) && candidate.name === name && candidate.scope === "all",
          );
          if (item !== undefined) {
            if (options?.forProvider && item.projectKey !== undefined) return undefined;
            const value = yield* vault.get(item.id);
            if (value === undefined) return undefined;
            if (expired(item, yield* Clock.currentTimeMillis)) {
              yield* removeUnlocked(item.id);
              return undefined;
            }
            return value;
          }
          const copied = (yield* liveCopied).find((candidate) => candidate.name === name);
          if (copied === undefined) return undefined;
          const value = yield* copiedValue(copied);
          return value === undefined || expired(copied, yield* Clock.currentTimeMillis)
            ? undefined
            : value;
        }).pipe(lock.withPermits(1)),
      prepare: (name, threadId, options) =>
        Effect.gen(function* () {
          const includeShared = options?.includeShared ?? true;
          const { item, partnerId } = yield* find(name, threadId, includeShared);
          if (options?.expectedId !== undefined && item.id !== options.expectedId)
            return yield* new ApiKeyError({ reason: "unavailable" });
          const now = yield* Clock.currentTimeMillis;
          for (const [token, record] of tickets) if (record.expiresAt <= now) tickets.delete(token);
          if (tickets.size >= 256) tickets.delete(tickets.keys().next().value!);
          // The letter keeps a ticket from starting with "-", which the CLI reads as a flag.
          const token = `t${Buffer.from(
            yield* crypto.randomBytes(32).pipe(Effect.mapError(storageError)),
          ).toString("base64url")}`;
          tickets.set(token, {
            id: item.id,
            name,
            threadId,
            includeShared,
            expiresAt: now + 60_000,
            project: options?.project,
            binding: assignedProjectKey(item),
            partnerId,
            target: projectTarget(item, machine),
          });
          return token;
        }).pipe(lock.withPermits(1)),
      exchange: (token) =>
        Effect.gen(function* () {
          const { name, item, threadId, until, includeShared, project, partnerId } =
            yield* store.redeem(token, privateToolChat);
          const target = projectTarget(item, machine);
          if (!target) return yield* new ApiKeyError({ reason: "invalid_connection" });
          const ttl = Math.min(until, item.expiresAt ?? until) - (yield* Clock.currentTimeMillis);
          const matches = (row: ApiKeyMetadata) =>
            row.id === item.id &&
            projectTarget(row, machine) === target &&
            Equal.equals(assignedProjectKey(row), assignedProjectKey(item));
          const grant = yield* Effect.tryPromise({
            try: () =>
              gate.oneRequest(
                {
                  thread: threadId,
                  target,
                  provider: assignedProjectKey(item)?.provider ?? item.provider,
                  ...(project ? { project: usage.forRequest(item.id, project) } : {}),
                  valid: (rows) => {
                    const current = projectChoice(seenBy(rows, threadId, includeShared), name);
                    return (
                      current !== undefined &&
                      matches(current) &&
                      (!partnerId || modalPartner(rows, current)?.id === partnerId)
                    );
                  },
                  // Recheck on actual use. A rotation, disconnection, expiry or
                  // change to shared status while a CLI starts revokes the grant.
                  use: async () => {
                    const live = await launch(
                      find(name, threadId, includeShared).pipe(lock.withPermits(1)),
                    );
                    if (
                      live.partnerId !== partnerId ||
                      !matches(live.item) ||
                      !privateToolChat(threadId)
                    )
                      return;
                    if (live.second) {
                      const idFirst = live.item.projectKey?.provider === MODAL_ID;
                      return {
                        modalId: Redacted.value(idFirst ? live.value : live.second),
                        modalSecret: Redacted.value(idFirst ? live.second : live.value),
                      };
                    }
                    return Redacted.value(live.value);
                  },
                },
                ttl,
              ),
            catch: () => new ApiKeyError({ reason: "invalid_ticket" }),
          });
          return { name, ...grant };
        }),
      redeem: (token, allowed) =>
        Effect.gen(function* () {
          const ticket = tickets.get(token);
          tickets.delete(token);
          const at = yield* Clock.currentTimeMillis;
          for (const [used, until] of spent) if (until <= at) spent.delete(used);
          if (ticket === undefined && spent.has(token))
            return yield* new ApiKeyError({ reason: "invalid_ticket", used: true });
          if (
            ticket === undefined ||
            ticket.expiresAt <= at ||
            allowed?.(ticket.threadId) === false
          )
            return yield* new ApiKeyError({ reason: "invalid_ticket" });
          if (spent.size >= 256) spent.delete(spent.keys().next().value!);
          spent.set(token, at + SPENT_KEEP_MS);
          const { item, value, partnerId } = yield* find(
            ticket.name,
            ticket.threadId,
            ticket.includeShared,
          );
          // A vault unlock can outlast the ticket, even when the key itself never expires.
          if (
            ticket.expiresAt <= (yield* Clock.currentTimeMillis) ||
            allowed?.(ticket.threadId) === false
          )
            return yield* new ApiKeyError({ reason: "invalid_ticket" });
          if (
            item.id !== ticket.id ||
            partnerId !== ticket.partnerId ||
            projectTarget(item, machine) !== ticket.target ||
            !Equal.equals(assignedProjectKey(item), ticket.binding)
          )
            return yield* new ApiKeyError({ reason: "unavailable" });
          return {
            name: ticket.name,
            ...(partnerId ? { partnerId } : {}),
            value,
            item,
            threadId: ticket.threadId,
            project: ticket.project,
            until: ticket.expiresAt,
            includeShared: ticket.includeShared,
          };
        }).pipe(lock.withPermits(1)),
    });
    const sweepSafely = sweep.pipe(
      Effect.catch(() => Effect.logWarning("Could not sweep expired API keys")),
    );
    yield* sweepSafely;
    yield* Effect.sleep("1 minute").pipe(
      Effect.andThen(sweepSafely),
      Effect.forever,
      Effect.forkScoped({ startImmediately: true }),
    );
    return store;
  });

/** `alone`: `machine` is a computer by itself, with no second one to exchange keys with. */
export const layerForDevice = (machine?: Writer, alone = false) =>
  Layer.effect(ApiKeyStore, make(machine, alone)).pipe(Layer.provide(ServerSecretStore.layer));
export const layer = layerForDevice();

/**
 * Whether this server is the installed app or `sshcode serve` of this account: the computer whose
 * saved keys a chat's commands use once the person allows it. The commands an agent's shell starts
 * open the vault entries of exactly this folder (`installedStateDir`), never of one their caller
 * names. A development server, a QA sandbox and a copy with a folder of its own therefore keep keys
 * the earlier way and never reach the installed app's entries. Windows has no such commands yet.
 */
export const installedComputer = (input: {
  readonly platform: NodeJS.Platform;
  readonly stateDir: string;
  /** The home folder of the account itself, which is what those commands read. Not `HOME`. */
  readonly accountHome: string | undefined;
  readonly devUrl: URL | undefined;
  readonly qaSandbox: string | undefined;
  readonly vitest?: string | undefined;
}) =>
  (input.platform === "darwin" || input.platform === "linux") &&
  !input.devUrl &&
  !input.qaSandbox &&
  !input.vitest &&
  !!input.accountHome &&
  input.stateDir === installedStateDir(input.accountHome);

/**
 * An installation is one computer by itself. Where the stored list needs a name for it, that is
 * "Mac" on every system: the only name earlier versions read.
 */
export const layerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    const installed = installedComputer({
      platform: yield* HostProcess.Platform,
      stateDir: config.stateDir,
      accountHome: yield* Effect.try(() => NodeOS.userInfo().homedir).pipe(
        Effect.orElseSucceed(() => undefined),
      ),
      devUrl: config.devUrl,
      qaSandbox: env.T3CODE_QA_SANDBOX,
      vitest: env.VITEST,
    });
    return installed
      ? layerForDevice("Mac", true).pipe(Layer.provide(ApiKeyVault.layer))
      : layer.pipe(Layer.provide(ApiKeyVault.layerLive));
  }),
);
