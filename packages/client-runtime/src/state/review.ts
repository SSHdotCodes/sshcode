import {
  type ReviewDiffPreviewInput,
  VcsUnsupportedOperationError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { request } from "../rpc/client.ts";
import { Atom, type AsyncResult } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

/** The content version each file's patch was last read at. */
const readVersions = new WeakMap<object, string | undefined>();

/**
 * Whether the patch of `query` has to be read again now that its file is at `version`, which counts
 * as read from here on. A file without a version is read again for every `renewed` preview and
 * whenever its patch is `opened` from an earlier visit; a versioned one only once it changed.
 */
export function patchNeedsReading(
  query: object,
  input: {
    readonly version: string | undefined;
    readonly result: AsyncResult.AsyncResult<unknown, unknown>;
    readonly opened: boolean;
    readonly renewed: boolean;
  },
): boolean {
  const { version, result, opened, renewed } = input;
  const known = readVersions.get(query);
  readVersions.set(query, version);
  if (known !== undefined && known !== version) return true;
  if (opened && (result._tag === "Initial" || result.waiting)) return false;
  return (opened || renewed) && (known === undefined || result._tag === "Failure");
}

/** Has the next preview read this patch again, whatever its version. */
export function forgetPatchVersion(query: object): void {
  readVersions.delete(query);
}

export function createReviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const patchReads = Semaphore.makeUnsafe(4);
  const diffFileScheduler = createAtomCommandScheduler();
  return {
    diffPreview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:review:diff-preview",
      tag: WS_METHODS.reviewGetDiffPreview,
      staleTimeMs: 5_000,
    }),
    diffFilePatch: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:review:diff-file-patch",
      staleTimeMs: 5 * 60_000,
      execute: (input: {
        request: ReviewDiffPreviewInput & { file: NonNullable<ReviewDiffPreviewInput["file"]> };
        cacheKey: string;
      }) =>
        request(WS_METHODS.reviewGetDiffPreview, input.request).pipe(
          patchReads.withPermit,
          Effect.flatMap((result) => {
            const source = result.sources.find(
              (source) => source.kind === input.request.file.sourceKind,
            );
            return source
              ? Effect.succeed(source)
              : Effect.fail(
                  new VcsUnsupportedOperationError({
                    operation: "review.diffFilePatch",
                    kind: "git",
                    detail: "Diff no longer available. Refresh the comparison.",
                  }),
                );
          }),
        ),
    }),
    diffFileContents: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:review:diff-file-contents",
      tag: WS_METHODS.reviewGetDiffFileContents,
      scheduler: diffFileScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.cwd,
            input.sourceKind,
            input.baseRef,
            input.headRef,
            input.oldPath,
            input.newPath,
            input.changeType,
          ]),
      },
    }),
  };
}
