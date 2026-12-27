import {
  WS_METHODS,
  type SourceControlDiscoveryInput,
  type SourceControlDiscoveryResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { request } from "../rpc/client.ts";
import { Atom } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import { invalidateCachedVcsRefs } from "./vcsRefInvalidation.ts";

/** Settings can use each answer immediately. Other callers need a complete inventory. */
export const scanSourceControl = Effect.fnUntraced(function* (
  input: SourceControlDiscoveryInput,
  emit: (value: SourceControlDiscoveryResult) => Effect.Effect<void>,
  shown: Option.Option<SourceControlDiscoveryResult>,
) {
  const previous = Option.getOrUndefined(shown);
  const first = yield* request(WS_METHODS.serverDiscoverSourceControl, input);
  const probes = first.probes;
  if (!probes) return first;

  // Keep expanded forms mounted while rescanning, including drafts the user is editing.
  const rows: SourceControlDiscoveryResult[] = probes.map((probe) => ({
    versionControlSystems:
      previous?.versionControlSystems.filter((item) => "vcs" in probe && item.kind === probe.vcs) ??
      [],
    sourceControlProviders:
      previous?.sourceControlProviders.filter(
        (item) => "provider" in probe && item.kind === probe.provider,
      ) ?? [],
  }));
  const snapshot = () => ({
    versionControlSystems: rows.flatMap((row) => row.versionControlSystems),
    sourceControlProviders: rows.flatMap((row) => row.sourceControlProviders),
  });

  let remaining = probes.length;
  yield* Effect.forEach(
    probes,
    (probe, index) =>
      request(WS_METHODS.serverDiscoverSourceControl, { probe }).pipe(
        Effect.flatMap((result) => {
          rows[index] = result;
          return --remaining === 0 ? Effect.void : emit(snapshot());
        }),
      ),
    { concurrency: "unbounded", discard: true },
  );
  return snapshot();
});

export function createSourceControlEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  return {
    discovery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:source-control-discovery",
      tag: WS_METHODS.serverDiscoverSourceControl,
      execute: scanSourceControl,
    }),
    repository: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:repository",
      tag: WS_METHODS.sourceControlLookupRepository,
    }),
    cloneRepository: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:clone-repository",
      tag: WS_METHODS.sourceControlCloneRepository,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    // Clone-backed project creation. The RPC returns once the project exists
    // and the clone runs in the background; `projectClones` carries progress.
    startProjectClone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:project-clone-start",
      tag: WS_METHODS.projectCloneStart,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    // Cancel and retry share the start queue so a double click cannot race
    // two actions against the same clone.
    cancelProjectClone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:project-clone-cancel",
      tag: WS_METHODS.projectCloneCancel,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    retryProjectClone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:project-clone-retry",
      tag: WS_METHODS.projectCloneRetry,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    // Every clone the environment tracks. Empty until a clone starts; a
    // finished clone drops out after a grace period, a failed one stays.
    projectClones: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:source-control:project-clones",
      tag: WS_METHODS.subscribeProjectClones,
    }),
    publishRepository: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:publish-repository",
      tag: WS_METHODS.sourceControlPublishRepository,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: (target, registry) =>
        invalidateCachedVcsRefs(registry, {
          environmentId: target.environmentId,
          cwd: target.input.cwd,
        }),
    }),
  };
}
