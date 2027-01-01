import {
  HarnessUpdateDeferredError,
  healsByItself,
  installRelease,
  lastUpdate,
  recoverUpdate,
  skipRelease,
  undoUpdate,
  sourceCheckLabel,
  type RecordOfUpdate,
} from "./HarnessRollout.ts";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeUtil from "node:util";

import { parseSemver, compareSemverVersions } from "@t3tools/shared/semver";
import * as ModelManifest from "./ModelManifest.ts";
import { resolveProviderCompatibility } from "./providerCompatibility.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeTargetedProviderUpdateAction,
  resolveLatestProviderVersion,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { ScheduledCatalogRefresh } from "@t3tools/provider-core/server/managedProvider";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderInstallation } from "@t3tools/provider-core/server/maintenance";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const UPDATE_TIMEOUT_MS = 5 * 60_000;
// Without it, an installer that ignores the first signal keeps the update lock for good.
const UPDATE_FORCE_KILL_AFTER = Duration.seconds(2);
const UPDATE_OUTPUT_MAX_BYTES = 10_000;
// Every progress publish resends the provider list to each client, so the
// installer's output is sampled rather than forwarded line by line.
const UPDATE_PROGRESS_INTERVAL = Duration.seconds(1);
const UPDATE_PROGRESS_MAX_LENGTH = 200;
// An installer may write for minutes without a line ending; only its tail matters.
const UPDATE_PARTIAL_LINE_MAX_LENGTH = 4_096;

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface ProviderMaintenanceRunnerShape {
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          readonly targetVersion?: string | undefined;
          readonly undoId?: string | undefined;
          /** Background-only preconditions, never forwarded from WebSocket input. */
          readonly recoverId?: string;
          readonly automatic?: { readonly version: string; readonly current: string };
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("t3/provider/providerMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Data.TaggedError("ProviderMaintenanceCommandError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        // Resolve the executable for the host platform before spawning. On
        // Windows the update tools are batch shims (e.g. `npm` -> `npm.cmd`),
        // which a bare ChildProcess.spawn cannot launch (spawn npm ENOENT);
        // resolveSpawnCommand finds the real `.cmd` and routes it through the
        // shell. On Linux/macOS (incl. the WSL backend) this is a no-op.
        const resolved = yield* resolveSpawnCommand(
          input.command,
          input.args,
          input.env ? { env: input.env } : undefined,
        );
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              shell: resolved.shell,
              // Nobody can answer an update's question. It reads an ended input instead of waiting.
              stdin: "ignore",
              forceKillAfter: UPDATE_FORCE_KILL_AFTER,
              ...(input.env ? { env: input.env, extendEnv: true } : {}),
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: `The update command "${input.command}" did not start. Check that it is installed, then try again.`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() =>
          child.kill({ forceKillAfter: UPDATE_FORCE_KILL_AFTER }).pipe(Effect.ignore),
        );

        // Holds the newest output line not yet reported; the sampler takes it.
        const pendingProgress = yield* Ref.make<string | null>(null);
        const onProgress = input.onProgress;
        if (onProgress) {
          yield* Ref.getAndSet(pendingProgress, null).pipe(
            Effect.flatMap((line) => (line === null ? Effect.void : onProgress(line))),
            Effect.repeat(Schedule.spaced(UPDATE_PROGRESS_INTERVAL)),
            Effect.forkScoped,
          );
        }
        const trackProgress = <E>(stream: Stream.Stream<Uint8Array, E>) => {
          if (!onProgress) {
            return stream;
          }
          const decoder = new TextDecoder();
          let partialLine = "";
          return stream.pipe(
            Stream.tap((chunk) => {
              const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
              partialLine = split.partialLine;
              // A progress bar that redraws with a leading `\r` keeps its newest
              // frame unterminated, so that frame is the latest status.
              const line =
                toProgressLine(split.partialLine) ??
                split.lines.map(toProgressLine).findLast((value) => value !== null);
              return line ? Ref.set(pendingProgress, line) : Effect.void;
            }),
          );
        };

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: trackProgress(child.stdout),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: trackProgress(child.stderr),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: "The update was cut off. Try again.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          timedOut: false,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    return yield* collectCommandResult().pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(UPDATE_TIMEOUT_MS)),
      Effect.map((result) =>
        Option.match(result, {
          onSome: (value) => value,
          onNone: () =>
            ({
              stdout: "",
              stderr: "",
              exitCode: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
            }) satisfies ProviderMaintenanceCommandResult,
        }),
      ),
    );
  },
);

/**
 * Split a chunk of installer output into complete lines. `\r` ends a line too,
 * so a redrawn progress bar reports its latest frame.
 */
export function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-UPDATE_PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

/** Turn one raw output line into a short status message, or null if it has no text. */
export function toProgressLine(line: string): string | null {
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  return text.length <= UPDATE_PROGRESS_MAX_LENGTH
    ? text
    : `${text.slice(0, UPDATE_PROGRESS_MAX_LENGTH - 1)}…`;
}

/** `claude update` reads better in a status line than the full executable path. */
function describeCommand(command: ProviderMaintenanceCommandAction): string {
  const executable = command.executable.split(/[\\/]/).pop() || command.executable;
  return [executable, ...command.args].join(" ");
}

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

function failureMessage(result: ProviderMaintenanceCommandResult): string {
  if (result.timedOut) {
    return "The update took too long and was stopped. Try again.";
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    return `The update stopped with an error (code ${result.exitCode}). Try again, or run its command in a terminal.`;
  }
  return "The update did not finish. Try again.";
}

function isOutdatedProvider(provider: ServerProvider | undefined): boolean {
  return provider?.versionAdvisory?.status === "behind_latest";
}

function isStillInstalled(provider: ServerProvider): boolean {
  return provider.installed;
}

const UNREADABLE_RECORD =
  "SSHCode couldn't read the last update record. Check the installation before updating again.";
const TRIED_AGAIN = / and is tried again later$/;
/** `automatic`: SSHCode installs this agent's updates by itself, so it also comes back to this one. */
export function checkedState(
  record: RecordOfUpdate,
  name: string,
  automatic = false,
): ServerProviderUpdateState {
  const { phase, at, from, to } = record;
  const ok = phase === "updated" || phase === "undone";
  const proof = sourceCheckLabel(record);
  // The recorded cause beats a generic guess: a refused stage is not always a bad signature.
  const reason = record.reason?.replace(/\.$/, "").replace(TRIED_AGAIN, automatic ? "$&" : "");
  const because = reason ? `: ${reason}.` : ".";
  const next = !automatic
    ? "."
    : !record.retryFetch
      ? " until the next version."
      : /again/.test(reason ?? "")
        ? "."
        : ". SSHCode tries again by itself.";
  const message =
    phase === "updated"
      ? `Updated ${name} to ${to}${proof ? " · " + proof : ""}`
      : phase === "undone"
        ? `Restored ${name} ${from}`
        : phase === "restored"
          ? `${name} ${to} failed verification${because} Restored ${from}${next}`
          : phase === "failed" && record.reason
            ? `Couldn't install ${name} ${to}${because} Kept ${from}${next}`
            : record.sourceRefused
              ? `Couldn’t verify the source or signing identity for ${name} ${to}. Kept ${from}${next}`
              : phase === "failed"
                ? `Couldn't install ${name} ${to}. Kept ${from}${next}`
                : `Could not verify ${name} after the update${because} Check the installation.`;
  return {
    status: ok ? "succeeded" : "failed",
    startedAt: null,
    finishedAt: at,
    message,
    output: null,
    previousVersion: from,
    ...(phase === "updated" ? { undoId: record.id } : {}),
  };
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const manifestService = yield* ModelManifest.ModelManifest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const serviceScope = yield* Effect.scope;
  const runMaintenanceCommand = (
    update: ProviderMaintenanceCommandAction,
    onProgress: (line: string) => Effect.Effect<void>,
  ) =>
    update.run
      ? update.run.pipe(
          Effect.timeout(Duration.millis(update.timeoutMs ?? UPDATE_TIMEOUT_MS)),
          Effect.as({
            stdout: "",
            stderr: "",
            exitCode: 0,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          } satisfies ProviderMaintenanceCommandResult),
        )
      : runProviderMaintenanceCommandWithSpawner({
          spawner,
          command: update.executable,
          args: update.args,
          onProgress,
          ...(update.env ? { env: update.env } : {}),
        });
  // A checked install goes on without the window that asked for it, for 20 minutes at most. A
  // stopping server would wait for it as well until it is killed, before it has put its chats away.
  const stopping = new AbortController();
  const stopInstalls = () => stopping.abort();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGINT", stopInstalls);
      process.on("SIGTERM", stopInstalls);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGINT", stopInstalls);
        process.off("SIGTERM", stopInstalls);
      }),
  );
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "This provider is already being updated. Wait until that is done.",
      }),
  });

  const verifyRefreshedProvider = (
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
  ): Effect.Effect<VerifiedProviderRefresh> =>
    providerRegistry.getProviders.pipe(
      Effect.map((providers) => {
        const instanceIds: Array<ProviderInstanceId> = [];
        for (const candidate of providers) {
          if (candidate.driver === provider && candidate.instanceId === instanceId) {
            instanceIds.push(candidate.instanceId);
          }
        }
        return instanceIds;
      }),
      Effect.flatMap((instanceIds) =>
        instanceIds.length === 0
          ? providerRegistry.refreshInstance(instanceId)
          : Effect.forEach(
              instanceIds,
              (instanceId) => providerRegistry.refreshInstance(instanceId),
              {
                concurrency: "unbounded",
                discard: true,
              },
            ).pipe(Effect.andThen(providerRegistry.getProviders)),
      ),
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              {
                ...refreshedProvider,
                version: maintenanceCapabilities.installedVersion ?? refreshedProvider.version,
              },
              maintenanceCapabilities,
            ).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            ),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedProviders): VerifiedProviderRefresh => ({
            providers,
            verifiedProviders,
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider post-update version verification failed", {
              provider,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
              }),
            ),
          ),
        );
      }),
    );

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetVersion = typeof target === "string" ? undefined : target.targetVersion;
    const automatic = typeof target === "string" ? undefined : target.automatic;
    const undoId = typeof target === "string" ? undefined : target.undoId;
    const recoverId = typeof target === "string" ? undefined : target.recoverId;
    const targetKey = `instance:${instanceId}`;
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const update = capabilities.update;
    if (!update || (undoId && (!update.installation || targetVersion || automatic))) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "SSHCode cannot update this provider. Update it the way you installed it.",
      });
    }

    const lastRecord = (installation: ProviderInstallation) =>
      Effect.tryPromise({
        try: () => lastUpdate(installation),
        catch: (cause) =>
          new ProviderMaintenanceCommandError({
            message: UNREADABLE_RECORD,
            cause,
          }),
      });
    // Read before this request may have to wait for another account's update of the same program.
    const lastWhenAsked = update.installation
      ? yield* lastRecord(update.installation).pipe(
          Effect.map((record) => record?.id),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;

    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action: "update",
        state,
      });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        const finish = (state: ServerProviderUpdateState) =>
          setUpdateState(state).pipe(Effect.map((providers) => ({ providers })));
        const startedAtRef = yield* Ref.make<string | null>(null);

        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            const setRunningMessage = (message: string) =>
              setUpdateState(
                makeUpdateState({
                  status: "running",
                  startedAt,
                  finishedAt: null,
                  message,
                }),
              ).pipe(Effect.asVoid);
            yield* setRunningMessage("Checking for the latest version");

            // The cached capabilities chose the lock; re-derive ownership
            // now so the command that runs matches the executable as it is
            // at click time, not as it was at the last health refresh.
            const fresh = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            if (!fresh.update || fresh.update.lockKey !== update.lockKey) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message:
                    "This provider was installed anew in the meantime. Refresh, then update again.",
                }),
              );
            }

            const installation = fresh.update.installation;
            if (
              update.installation &&
              (!installation ||
                installation.entry !== update.installation.entry ||
                installation.root !== update.installation.root ||
                installation.key !== update.installation.key)
            ) {
              if (undoId)
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: "The installation changed. This update can no longer be undone.",
                  }),
                );
              // Accounts that share one install (e.g. two accounts on one CLI) are updated one after
              // the other: the first one's update replaced it. Current now means done.
              const { verifiedProviders } = yield* verifyRefreshedProvider(
                provider,
                fresh,
                instanceId,
              );
              const current =
                installation !== undefined &&
                verifiedProviders.length > 0 &&
                !verifiedProviders.some((verified) => isOutdatedProvider(verified));
              return yield* finish(
                makeUpdateState({
                  status: current ? "succeeded" : "unchanged",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: current
                    ? "Provider updated."
                    : "This provider was installed anew in the meantime.",
                }),
              );
            }
            const self = providerRegistry.getProviders.pipe(
              Effect.map((all) => all.find((p) => p.instanceId === instanceId)),
            );
            const name = (yield* self)?.displayName ?? provider;
            const publish = (record: RecordOfUpdate) =>
              Effect.gen(function* () {
                const checked = yield* providerRegistry
                  .getProviderMaintenanceCapabilitiesForInstance(instanceId, provider, {
                    fresh: true,
                  })
                  .pipe(Effect.option);
                if (Option.isSome(checked) && providerRegistry.noteRelease)
                  yield* providerRegistry.noteRelease(
                    instanceId,
                    checked.value,
                    checked.value.latestVersion ?? null,
                  );
                yield* refreshModels(instanceId);
                // The regular check brings the other accounts on this program along by itself.
                if (!automatic) yield* refreshSiblings(record).pipe(Effect.ignoreCause);
                const updatesItself = (yield* self)?.automaticUpdates === true;
                if ((automatic || recoverId) && updatesItself && healsByItself(record))
                  return { providers: yield* setUpdateState(null) };
                return yield* finish({ ...checkedState(record, name, updatesItself), startedAt });
              });
            const refreshModels = (id: ProviderInstanceId) =>
              providerRegistry.refreshHarnessModels
                ? providerRegistry.refreshHarnessModels(id)
                : providerRegistry.refreshInstance(id).pipe(Effect.ignore);
            /** Their cards show the new version now, and its models as soon as they are read. */
            const refreshSiblings = Effect.fnUntraced(function* (record: RecordOfUpdate) {
              for (const sibling of yield* providerRegistry.getProviders) {
                if (
                  sibling.instanceId === instanceId ||
                  sibling.driver !== provider ||
                  !sibling.enabled
                )
                  continue;
                const theirs =
                  yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
                    sibling.instanceId,
                    provider,
                  );
                const shared = theirs.update?.installation;
                if (!shared || shared.entry !== installation?.entry) continue;
                // The same Undo on another account was just consumed or superseded.
                if (
                  sibling.updateState?.undoId &&
                  (record.phase !== "updated" || sibling.updateState.undoId !== record.id)
                )
                  yield* providerRegistry.setProviderMaintenanceActionState({
                    instanceId: sibling.instanceId,
                    action: "update",
                    state:
                      record.phase === "updated"
                        ? checkedState(record, sibling.displayName ?? provider)
                        : null,
                  });
                if (providerRegistry.noteRelease)
                  yield* providerRegistry.noteRelease(
                    sibling.instanceId,
                    theirs,
                    theirs.latestVersion ?? null,
                  );
                yield* refreshModels(sibling.instanceId).pipe(
                  Effect.ignoreCause,
                  Effect.forkIn(serviceScope),
                );
              }
            });
            // A cut switch can look current even when the new program cannot start. Finish it
            // first. Recovery may change the selected version, invalidating this request's Undo base.
            const last = installation ? yield* lastRecord(installation) : undefined;
            if (recoverId || last?.phase === "checking" || last?.phase === "blocked") {
              if (!installation)
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: "This provider was installed anew in the meantime.",
                  }),
                );
              const record = yield* Effect.tryPromise({
                try: async () =>
                  recoverId && last?.id !== recoverId
                    ? last
                    : recoverUpdate(installation, stopping.signal),
                catch: (cause) =>
                  new ProviderMaintenanceCommandError({
                    message:
                      "The update was cut off, and the version before it could not be checked. Update again.",
                    cause,
                  }),
              }).pipe(Effect.uninterruptible);
              // Settled by somebody who installed the program anew: nothing to say about it.
              return record ? yield* publish(record) : { providers: yield* setUpdateState(null) };
            }
            if (undoId) {
              if (!installation)
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: "There is no earlier version to go back to.",
                  }),
                );
              yield* setRunningMessage("Checking the previous release");
              return yield* publish(
                yield* Effect.tryPromise({
                  try: () => undoUpdate(installation, undoId, stopping.signal),
                  catch: () =>
                    new ProviderMaintenanceCommandError({
                      message: "The earlier version could not be put back. Try again.",
                      cause: undefined,
                    }),
                }).pipe(Effect.uninterruptible),
              );
            }
            const manifest = yield* manifestService.current;
            const candidateVersion =
              targetVersion ??
              (yield* resolveLatestProviderVersion(fresh).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(
                  ProviderLatestVersions.ProviderLatestVersions,
                  latestVersions,
                ),
              ));
            const advisory =
              resolveProviderCompatibility(manifest.compatibility, provider, candidateVersion) ??
              resolveProviderCompatibility(
                ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                provider,
                candidateVersion,
              );
            const command =
              targetVersion !== undefined
                ? makeTargetedProviderUpdateAction(fresh, targetVersion)
                : fresh.update;
            const rejected =
              targetVersion !== undefined
                ? !command ||
                  advisory?.recommendedVersion !== targetVersion ||
                  advisory.status !== "supported"
                : advisory?.status === "broken" || advisory?.status === "unsupported";
            if (rejected || !command) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message:
                    targetVersion !== undefined
                      ? "This version is no longer recommended, or it cannot be installed here. Refresh the providers."
                      : "The newest version does not work with this SSHCode yet, so it was not installed.",
                }),
              );
            }
            const previousProvider = (yield* providerRegistry.getProviders).find(
              (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
            );
            const previousVersion = (fresh.installedVersion ?? previousProvider?.version)?.replace(
              /^v/,
              "",
            );
            if (automatic) {
              // Compare again under the same lock as Settings, after any manual
              // update or change of the launcher. Never target an old release.
              const changed =
                !previousProvider?.enabled ||
                !previousProvider.installed ||
                previousVersion !== automatic.current ||
                candidateVersion !== automatic.version ||
                !isNewRelease(fresh, previousVersion, candidateVersion);
              const active = command.allowDuringUse
                ? []
                : yield* providerRegistry.activeHarnesses ?? Effect.succeed(null);
              if (
                changed ||
                isHarnessBusy(provider, yield* providerRegistry.getProviders, active)
              ) {
                return yield* finish(
                  makeUpdateState({
                    status: "unchanged",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: changed
                      ? "The provider or its newest version changed in the meantime. Update again."
                      : "Waiting for active chats to finish.",
                  }),
                );
              }
            }
            if (installation) {
              // Another account on this program was updated a moment ago, or somebody did it by hand.
              if (!targetVersion && isCurrentRelease(fresh, previousVersion, candidateVersion)) {
                if (last?.phase === "updated" && last.to === previousVersion)
                  return yield* publish(last);
                if (providerRegistry.noteRelease)
                  yield* providerRegistry.noteRelease(instanceId, fresh, candidateVersion);
                return yield* finish(
                  makeUpdateState({
                    status: "succeeded",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: `${name} is up to date.`,
                  }),
                );
              }
              if (!previousVersion || !candidateVersion)
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: !previousVersion
                      ? "SSHCode couldn't check the installed version. Check the installation."
                      : "SSHCode couldn't check the latest version. Try again later.",
                  }),
                );
              if (targetVersion || !isNewRelease(fresh, previousVersion, candidateVersion)) {
                return yield* finish(
                  makeUpdateState({
                    status: "unchanged",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: "There is no newer version to install.",
                  }),
                );
              }
              // Another account asked for the same release, and it failed while this request waited.
              if (
                !automatic &&
                last &&
                last.id !== lastWhenAsked &&
                last.to === candidateVersion &&
                (last.phase === "failed" || last.phase === "restored")
              )
                return yield* publish(last);
              yield* setRunningMessage(`Checking ${name} ${candidateVersion}`);
              // A skipped release was logged when it failed.
              if (automatic && last && skipRelease(last, candidateVersion))
                return yield* publish(last);

              let deferredMessage: string | null = null;
              const record = yield* Effect.tryPromise({
                try: async () => {
                  const signal = AbortSignal.timeout(command.timeoutMs ?? 21 * 60_000);
                  try {
                    return await installRelease(
                      installation,
                      previousVersion,
                      candidateVersion,
                      async () => {
                        if (!command.run)
                          throw new ProviderMaintenanceCommandError({
                            message: "Missing release selector.",
                            cause: undefined,
                          });
                        await Effect.runPromise(command.run, {
                          signal: AbortSignal.any([signal, stopping.signal]),
                        });
                      },
                      signal,
                      stopping.signal,
                    );
                  } catch (error) {
                    if (error instanceof HarnessUpdateDeferredError) {
                      deferredMessage = error.message;
                      return null;
                    }
                    throw error;
                  }
                },
                catch: (cause) =>
                  new ProviderMaintenanceCommandError({
                    message: "The update could not be checked. Try again.",
                    cause,
                  }),
              }).pipe(Effect.uninterruptible);
              if (record === null) {
                return yield* finish(
                  makeUpdateState({
                    status: "unchanged",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: deferredMessage ?? "Waiting for another update to finish.",
                  }),
                );
              }
              if (record.phase !== "updated")
                yield* Effect.logWarning("Provider update did not install", {
                  instanceId,
                  from: record.from,
                  to: record.to,
                  phase: record.phase,
                  reason: record.reason ?? null,
                });
              return yield* publish(record);
            }
            // A third-party or explicitly pinned command is never an
            // unattended installer, even if it has a manual Update button.
            if (automatic)
              return yield* finish(
                makeUpdateState({
                  status: "unchanged",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message:
                    "This provider was installed on its own, so SSHCode does not update it by itself.",
                }),
              );
            // Keep the pre-update installer: a broken update may remove the
            // executable used to resolve ownership, prefix, and environment.
            const restore = previousVersion
              ? makeTargetedProviderUpdateAction(fresh, previousVersion)
              : null;
            yield* setRunningMessage(`Running ${describeCommand(command)}`);
            const result = yield* runMaintenanceCommand(command, setRunningMessage);
            const finishedAt = yield* nowIso;
            if (result.timedOut || result.exitCode !== 0) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: failureMessage(result),
                  output: commandOutput(result),
                }),
              );
            }

            yield* setRunningMessage("Verifying the installed version");
            // Homebrew's "latest" moves once the upgrade lands; read it again.
            const verified = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            if (providerRegistry.noteRelease && verified.latestVersion) {
              yield* providerRegistry.noteRelease(instanceId, verified, verified.latestVersion);
            }
            const { verifiedProviders } = yield* verifyRefreshedProvider(
              provider,
              verified,
              instanceId,
            );
            if (verifiedProviders.some((candidate) => !isStillInstalled(candidate))) {
              const retryMessage = "Run the update again in a few minutes.";
              if (!restore) {
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: previousVersion
                      ? `The provider cannot start after the update, and this installer cannot restore the previous version. ${retryMessage}`
                      : `The provider cannot start after the update, and its previous version is unknown. ${retryMessage}`,
                    output: commandOutput(result),
                  }),
                );
              }

              yield* setRunningMessage(
                `The new version did not start. Restoring ${previousVersion}`,
              );
              const recovery = yield* Effect.gen(function* () {
                const restoreResult = yield* runMaintenanceCommand(restore, setRunningMessage);
                yield* setRunningMessage("Verifying the restored version");
                const restoredCapabilities =
                  yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
                    instanceId,
                    provider,
                    { fresh: true },
                  );
                const restored = yield* verifyRefreshedProvider(
                  provider,
                  restoredCapabilities,
                  instanceId,
                );
                return {
                  result: restoreResult,
                  restored:
                    !restoreResult.timedOut &&
                    restoreResult.exitCode === 0 &&
                    restored.verifiedProviders.length > 0 &&
                    restored.verifiedProviders.every(
                      (candidate) =>
                        isStillInstalled(candidate) &&
                        candidate.version?.replace(/^v/, "") === previousVersion,
                    ),
                };
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Provider version restore failed", {
                    provider,
                    errorTag: causeErrorTag(cause),
                  }).pipe(Effect.as({ result: null, restored: false })),
                ),
              );
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: recovery.restored
                    ? `The new version did not start, so ${previousVersion} was put back. Its download may still be publishing: try again in a few minutes.`
                    : `The provider could not start after the update, and restoring ${previousVersion} failed. ${retryMessage}`,
                  output:
                    truncateText(
                      [
                        commandOutput(result),
                        recovery.result ? commandOutput(recovery.result) : null,
                      ]
                        .filter(Boolean)
                        .join("\n\n"),
                      UPDATE_OUTPUT_MAX_BYTES,
                    ) || null,
                }),
              );
            }
            // A missing version alone is not held against a starting tool:
            // Cursor's `about` probe can fail transiently on a healthy binary.
            const couldNotVerify =
              verifiedProviders.length === 0 ||
              verifiedProviders.some(
                (verifiedProvider) =>
                  targetVersion !== undefined &&
                  verifiedProvider.version?.replace(/^v/, "") !== targetVersion,
              );
            const stillOutdated =
              targetVersion === undefined &&
              verifiedProviders.some((verifiedProvider) => isOutdatedProvider(verifiedProvider));
            return yield* finish(
              makeUpdateState({
                status: couldNotVerify || stillOutdated ? "unchanged" : "succeeded",
                startedAt,
                finishedAt,
                message: couldNotVerify
                  ? "The update ran, but SSHCode could not read the new version. Refresh the providers."
                  : stillOutdated
                    ? "The update ran, but the old version is still there. Another copy may be installed on this computer."
                    : "Provider updated.",
                output: commandOutput(result),
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            yield* Effect.logWarning("Provider update failed", {
              instanceId,
              cause: Cause.pretty(cause),
            });
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message:
                  failure instanceof Error
                    ? failure.message
                    : "The update did not finish. Try again.",
                output: null,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    const run = commandCoordinator
      .withCommandLock({
        targetKey,
        // Settings, Undo and the unattended pass share one machine lock.
        lockKey: update.installation ? "checked-harness-release" : update.lockKey,
        onQueued: setQueuedState,
        run: runProviderUpdate(),
      })
      .pipe(
        Effect.catchTags({
          MachineLockError: () =>
            Effect.gen(function* () {
              const providers = yield* setUpdateState(
                makeUpdateState({
                  status: "failed",
                  startedAt: null,
                  finishedAt: yield* nowIso,
                  message:
                    "SSHCode couldn't lock the update. Check the temporary folder and free disk space, then try again.",
                }),
              );
              return { providers };
            }),
        }),
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );
    if (automatic || recoverId) return yield* run;
    // The window that asked may close or lose its connection. Ending the installer with it would
    // leave half a program behind, and a card that says "running" until the next start.
    return yield* Effect.forkIn(run, serviceScope).pipe(Effect.flatMap(Fiber.join));
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());

export function isNewRelease(
  capabilities: ProviderMaintenanceCapabilities,
  current: string | null | undefined,
  latest: string | null | undefined,
) {
  if (!current || !latest || !parseSemver(current) || !parseSemver(latest)) return false;
  if (!/^\d+\.\d+\.\d+(?:-R\d+(?:\.\d+)?)?$/.test(latest)) return false;
  return (capabilities.compareVersions ?? compareSemverVersions)(current, latest) < 0;
}

/** Nothing newer than `current` is published. */
function isCurrentRelease(
  capabilities: ProviderMaintenanceCapabilities,
  current: string | null | undefined,
  latest: string | null | undefined,
): latest is string {
  if (!current || !latest || !parseSemver(current) || !parseSemver(latest)) return false;
  return (capabilities.compareVersions ?? compareSemverVersions)(current, latest) >= 0;
}

/** A second account may still be using the same executable. If a run has
 * lost its instance mapping, wait rather than trying to guess the path. */
export function isHarnessBusy(
  driver: ProviderDriverKind,
  all: readonly ServerProvider[],
  active: readonly ProviderInstanceId[] | null,
) {
  return (
    active === null ||
    active.some((id) => {
      const owner = all.find((p) => p.instanceId === id);
      return !owner || owner.driver === driver;
    })
  );
}

export const checkInstalledHarnesses = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  runner: ProviderMaintenanceRunnerShape,
  options: {
    enabled: Effect.Effect<boolean>;
    automatic: Effect.Effect<boolean>;
    retryOnly?: ReadonlySet<ProviderInstanceId>;
    observeRelease?: (id: ProviderInstanceId, version: string) => void;
    refreshed?: Set<ProviderInstanceId>;
  },
) =>
  Effect.gen(function* () {
    const deferred = new Set<ProviderInstanceId>();
    if (!(yield* options.enabled)) return deferred;
    const automatic = yield* options.automatic;
    const seen = new Set<string>();
    const providers = yield* registry.getProviders;
    for (let provider of providers) {
      const id = provider.instanceId;
      if (!provider.enabled || (options.retryOnly && !options.retryOnly.has(id))) continue;
      yield* Effect.gen(function* () {
        const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
          id,
          provider.driver,
          { fresh: true },
        );
        // An interrupted activation may itself be why this provider is offline.
        // Recover its previous launcher before considering a publisher update.
        const update = capabilities.update;
        const installation = update?.installation;
        const record = installation
          ? yield* Effect.tryPromise(() => lastUpdate(installation)).pipe(
              Effect.tapError(() =>
                Effect.gen(function* () {
                  // One damaged receipt can block every account on this installation.
                  if (seen.has(installation.entry)) return;
                  seen.add(installation.entry);
                  const state = provider.updateState;
                  if (
                    state?.message === UNREADABLE_RECORD ||
                    state?.status === "running" ||
                    state?.status === "queued"
                  )
                    return;
                  yield* registry.setProviderMaintenanceActionState({
                    instanceId: id,
                    action: "update",
                    state: makeUpdateState({
                      status: "failed",
                      startedAt: null,
                      finishedAt: yield* nowIso,
                      message: UNREADABLE_RECORD,
                    }),
                  });
                }),
              ),
            )
          : undefined;
        if (provider.updateState?.message === UNREADABLE_RECORD)
          yield* registry.setProviderMaintenanceActionState({
            instanceId: id,
            action: "update",
            state: null,
          });
        if (record?.phase === "checking" || record?.phase === "blocked") {
          yield* runner.updateProvider({
            provider: provider.driver,
            instanceId: id,
            recoverId: record.id,
          });
          return;
        }
        // Installed or repaired since its last check, which a server repeats only when somebody looks.
        if (!provider.installed && capabilities.installedVersion)
          provider =
            (yield* registry.refreshInstance(id)).find((p) => p.instanceId === id) ?? provider;
        if (!provider.installed || provider.availability === "unavailable") return;
        const latest = yield* resolveLatestProviderVersion(capabilities);
        if (latest) options.observeRelease?.(id, latest);
        const current = (capabilities.installedVersion ?? provider.version)?.replace(/^v/, "");
        if (registry.noteRelease && latest) yield* registry.noteRelease(id, capabilities, latest);
        const told = provider.updateState;
        const upToDate = isCurrentRelease(capabilities, current, latest);
        if (
          (upToDate && (told?.status === "failed" || told?.status === "unchanged")) ||
          (told?.undoId && update?.installation && !record)
        )
          yield* registry.setProviderMaintenanceActionState({
            instanceId: id,
            action: "update",
            state: null,
          });
        // Once updated by hand, "couldn't install" and "kept" are no longer true.
        const stands =
          record !== undefined &&
          current === (record.phase === "updated" ? record.to : record.from) &&
          !(upToDate && (record.phase === "failed" || record.phase === "restored"));
        if (!update?.installation) return;
        if (
          stands &&
          !(automatic && healsByItself(record)) &&
          told?.status !== "running" &&
          told?.status !== "queued" &&
          told?.finishedAt !== record.at
        ) {
          yield* registry.setProviderMaintenanceActionState({
            instanceId: id,
            action: "update",
            state: checkedState(record, provider.displayName ?? provider.driver, automatic),
          });
        }
        if (
          !automatic ||
          !current ||
          !latest ||
          skipRelease(record, latest) ||
          !isNewRelease(capabilities, current, latest)
        )
          return;
        const key = update.lockKey + "\0" + (capabilities.packageName ?? provider.driver);
        if (seen.has(key)) return;
        seen.add(key);
        if (!update.allowDuringUse) {
          const active = yield* registry.activeHarnesses ?? Effect.succeed(null);
          if (isHarnessBusy(provider.driver, providers, active)) {
            deferred.add(id);
            return;
          }
        }
        if (!(yield* options.enabled) || !(yield* options.automatic)) return;
        const result = yield* runner.updateProvider({
          provider: provider.driver,
          instanceId: id,
          automatic: { version: latest, current },
        });
        const updated = result.providers.find((p) => p.instanceId === id);
        if (updated?.updateState?.status === "unchanged") deferred.add(id);
        if (updated?.updateState?.status === "succeeded") {
          options.refreshed?.add(id);
          // Refresh the other account cards for this same binary, once.
          for (const sibling of providers) {
            if (sibling.instanceId === id || !sibling.enabled || sibling.driver !== provider.driver)
              continue;
            const other = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
              sibling.instanceId,
              sibling.driver,
            );
            if (
              other.update?.lockKey !== update.lockKey ||
              other.packageName !== capabilities.packageName
            )
              continue;
            if (registry.refreshHarnessModels)
              yield* registry.refreshHarnessModels(sibling.instanceId);
            else yield* registry.refreshInstance(sibling.instanceId);
            options.refreshed?.add(sibling.instanceId);
            if (registry.noteRelease)
              yield* registry.noteRelease(sibling.instanceId, other, latest);
          }
        }
      }).pipe(
        // The others go on. Without this line, one that never gets updates looks like one that is current.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Could not check an agent for updates", { instanceId: id, cause }),
        ),
      );
    }
    return deferred;
  });

export const harnessCheckInterval = 30 * 60_000;

export function observeHarnessReleases() {
  const latest = new Map<ProviderInstanceId, string>();
  let changed = false;
  return {
    note: (id: ProviderInstanceId, version: string) => {
      const previous = latest.get(id);
      if (previous && previous !== version) changed = true;
      latest.set(id, version);
    },
    changed: () => {
      const result = changed;
      changed = false;
      return result;
    },
  };
}
export const refreshHarnessCatalogs = (
  registry: Pick<
    ProviderRegistry.ProviderRegistry["Service"],
    "getProviders" | "refreshHarnessModels"
  >,
  refreshed: ReadonlySet<ProviderInstanceId>,
) =>
  Effect.gen(function* () {
    const refresh = registry.refreshHarnessModels;
    if (!refresh) return;
    const candidates = (yield* registry.getProviders).filter(
      (p) =>
        p.enabled &&
        p.installed &&
        p.availability !== "unavailable" &&
        !refreshed.has(p.instanceId),
    );
    // Finish the plan accounts before polling gateways. Keep memory bounded
    // even with several authenticated accounts for the same CLI.
    for (const first of [true, false]) {
      const group = candidates.filter(
        (p) =>
          (p.driver === "claudeAgent" ||
            p.driver === "codex" ||
            p.driver === "grok" ||
            p.driver === "antigravity" ||
            !!p.usageLimits?.windows.length) === first,
      );
      yield* Effect.forEach(group, (p) => refresh(p.instanceId).pipe(Effect.ignoreCause), {
        concurrency: 2,
        discard: true,
      }).pipe(Effect.provideService(ScheduledCatalogRefresh, true));
    }
  });

/** Check for releases in the Mac app. Only a manual request can install a new version. */
export const startProviderUpdateChecks = (runner: ProviderMaintenanceRunnerShape) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (
      config.mode !== "desktop" ||
      config.devUrl ||
      (yield* HostProcess.Platform) !== "darwin" ||
      (yield* HostProcess.Environment).T3CODE_QA_SANDBOX
    )
      return;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const manifest = yield* ModelManifest.ModelManifest;
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = settings.getSettings.pipe(
      Effect.map((s) => s.enableProviderUpdateChecks !== false),
      Effect.orElseSucceed(() => false),
    );
    const releases = observeHarnessReleases();
    const options = {
      enabled,
      automatic: Effect.succeed(false),
      observeRelease: releases.note,
    };
    const pass = Effect.gen(function* () {
      if (!(yield* enabled)) return;
      yield* manifest.forceRefresh;
      const refreshed = new Set<ProviderInstanceId>();
      yield* checkInstalledHarnesses(registry, runner, { ...options, refreshed });
      const released = releases.changed();
      if (yield* enabled) yield* refreshHarnessCatalogs(registry, refreshed);
      if (released && (yield* enabled)) {
        // A new release can be followed by related SDK releases. Check once more.
        yield* checkInstalledHarnesses(registry, runner, options);
        releases.changed();
      }
      if (registry.refreshModelMetadata && (yield* enabled)) yield* registry.refreshModelMetadata;
    });
    // Use elapsed time so a clock correction cannot postpone the next check.
    const elapsedMs = Clock.monotonicTimeNanos.pipe(Effect.map((ns) => Number(ns / 1_000_000n)));
    yield* Effect.gen(function* () {
      yield* Effect.sleep("30 seconds");
      while (true) {
        const due = (yield* elapsedMs) + harnessCheckInterval;
        yield* pass.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("The regular check of the agents broke off", { cause }),
          ),
        );
        yield* Effect.sleep(Math.max(1000, due - (yield* elapsedMs)));
      }
    }).pipe(Effect.forkScoped);
  });
