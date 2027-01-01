// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ServerConfig from "../config.ts";
import { removeScratchFolder } from "../workspace/folderRemoval.ts";
import { changedSince } from "../retention/checkoutUse.ts";
import * as Settings from "../serverSettings.ts";

export const chatTempName = (threadId: string) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 12);

export interface ChatTempState {
  readonly threadId: string;
  readonly active: boolean;
  readonly removed: boolean;
}

export class ChatTemp extends Context.Service<
  ChatTemp,
  {
    readonly environment: NonNullable<ProviderHost["Service"]["prepareChatEnvironment"]>;
    readonly released: Stream.Stream<void>;
    readonly sweep: (states: ReadonlyArray<ChatTempState>, now: number) => Effect.Effect<void>;
  }
>()("t3/provider/ChatTemp") {}

/** Refuses anything but a real folder at `path`, and closes it to other users. */
const closeFolder = async (path: string, name: string) => {
  const info = await NodeFSP.lstat(path);
  if (!info.isDirectory()) throw new Error(`Invalid ${name}`);
  if ((info.mode & 0o777) !== 0o700) await NodeFSP.chmod(path, 0o700);
};

/**
 * Makes the folder of a chat, or takes the one that is there. An agent's program starts only
 * after this, and each step waits for the event loop, so it takes no step it can do without.
 */
const prepareFolder = async (root: string, directory: string) => {
  await closeFolder(root, "chat temp root").catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    await closeFolder(root, "chat temp root");
  });
  const isNew = await NodeFSP.mkdir(directory, { mode: 0o700 }).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    },
  );
  if (isNew) return;
  await closeFolder(directory, "chat temp directory");
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* Settings.ServerSettingsService;
  const env = yield* HostProcess.Environment;
  // A machine can point this at RAM (/tmp), so agent scratch files never reach its SSD.
  const root = NodePath.resolve(
    env.T3CODE_CHAT_TEMP_ROOT?.trim() || NodePath.join(config.stateDir, "tmp"),
  );
  const keepIdleMs = 3 * 24 * 60 * 60 * 1000;
  // Per chat folder: cleaning one up must not race its own chat's next process. Every start
  // passes here, so one lock for all of them made sixty starts wait for each other's disk calls.
  const folders = yield* KeyedLock.make<string>();
  const leases = new Map<string, number>();
  const revisions = new Map<string, number>();
  // A sweep follows every agent process that ends, and one scratch folder can hold a whole
  // checkout. A change seen in it keeps it for `keepIdleMs`, so it is not walked again before.
  const keptUntil = new Map<string, number>();
  const failedAt = new Map<string, number>();
  let nextRevision = 0;
  const released = yield* PubSub.unbounded<void>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(released));
  const environment: ChatTemp["Service"]["environment"] = (input) =>
    Effect.gen(function* () {
      if (input.threadId === null) return input.environment;
      const configured = (yield* settings.getSettings).providerInstances[input.instanceId];
      if (configured?.environment?.some((variable) => variable.name === "TMPDIR"))
        return input.environment;
      const name = chatTempName(input.threadId);
      const directory = NodePath.join(root, name);
      yield* Effect.acquireRelease(
        folders.withLock(
          name,
          Effect.tryPromise(async () => {
            await prepareFolder(root, directory);
            failedAt.delete(name);
            leases.set(name, (leases.get(name) ?? 0) + 1);
            revisions.set(name, ++nextRevision);
          }),
        ),
        () =>
          folders.withLock(
            name,
            Effect.sync(() => {
              const count = (leases.get(name) ?? 1) - 1;
              if (count === 0) leases.delete(name);
              else leases.set(name, count);
            }).pipe(Effect.andThen(PubSub.publish(released, undefined))),
          ),
      );
      return { ...input.environment, TMPDIR: directory, TMP: directory, TEMP: directory };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterProtocolError({
            driver: input.driver,
            detail: "Could not prepare the chat temp directory",
            cause,
          }),
      ),
    );

  const sweep: ChatTemp["Service"]["sweep"] = (states, now) =>
    Effect.gen(function* () {
      const rootInfo = yield* Effect.tryPromise(() => NodeFSP.lstat(root)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (rootInfo === null || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return;
      const byName = new Map(states.map((state) => [chatTempName(state.threadId), state]));
      const names = yield* Effect.tryPromise(() => NodeFSP.readdir(root));
      const present = new Set(names);
      for (const name of keptUntil.keys()) if (!present.has(name)) keptUntil.delete(name);
      for (const name of failedAt.keys()) if (!present.has(name)) failedAt.delete(name);
      let failures = 0;
      let first: unknown;
      for (const name of names) {
        if (!/^[a-f0-9]{12}$/.test(name) || leases.has(name)) continue;
        // A broken tree can be expensive to walk. Retry it hourly, not on every agent exit.
        const failed = failedAt.get(name);
        if (failed !== undefined && Math.abs(now - failed) < 60 * 60_000) continue;
        failedAt.delete(name);
        const state = byName.get(name);
        if (state?.active) continue;
        const directory = NodePath.join(root, name);
        const revision = revisions.get(name);
        yield* Effect.gen(function* () {
          const info = yield* Effect.tryPromise(() => NodeFSP.lstat(directory));
          if (!info.isDirectory() || info.isSymbolicLink()) return;
          if (!state?.removed) {
            if (now < (keptUntil.get(name) ?? 0)) return;
            // Walking a large inactive tree must not hold up new provider processes.
            const modifiedAt = yield* changedSince(directory, now - keepIdleMs);
            if (modifiedAt !== null) {
              keptUntil.set(name, Math.min(modifiedAt, now) + keepIdleMs);
              return;
            }
          }
          yield* folders.withLock(
            name,
            Effect.tryPromise(async () => {
              // A short-lived process may have opened and closed during the walk.
              if (leases.has(name) || revisions.get(name) !== revision) return;
              // Recheck identities after the walk. Never traverse a replaced root or chat symlink.
              const currentRoot = await NodeFSP.lstat(root);
              const current = await NodeFSP.lstat(directory);
              if (
                currentRoot.isSymbolicLink() ||
                currentRoot.ino !== rootInfo.ino ||
                currentRoot.dev !== rootInfo.dev ||
                current.ino !== info.ino ||
                current.dev !== info.dev ||
                current.isSymbolicLink()
              )
                return;
              await removeScratchFolder(directory);
              revisions.delete(name);
            }),
          );
        }).pipe(
          Effect.catch((cause) =>
            Effect.sync(() => {
              failedAt.set(name, now);
              failures++;
              first ??= { directory, cause };
            }),
          ),
        );
      }
      if (failures > 0)
        yield* Effect.logWarning("Could not remove chat temp directories", { failures, first });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not sweep chat temp directories", { root, cause }),
      ),
    );
  return ChatTemp.of({ environment, sweep, released: Stream.fromPubSub(released) });
});

export const layer = Layer.effect(ChatTemp, make);
