import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  clearOutbox: vi.fn<(environmentId: string) => Promise<void>>(),
  clearDrafts: vi.fn<(environmentId: string) => Promise<void>>(),
  clearPendingSends: vi.fn<(environmentId: string) => Promise<void>>(),
  clearRecentShortcuts: vi.fn<(environmentId: string) => Promise<void>>(),
  clearComposerErrors: vi.fn(),
  removeItemSync: vi.fn<(key: string) => void>(),
}));

vi.mock("expo-sqlite/kv-store", () => ({ default: { removeItemSync: harness.removeItemSync } }));
vi.mock("../persistence/imperative", () => ({
  removeRecentThreadShortcutsForEnvironment: harness.clearRecentShortcuts,
}));
vi.mock("../state/thread-outbox-removal", () => ({
  clearThreadOutboxEnvironment: harness.clearOutbox,
}));
vi.mock("../state/pending-sends", () => ({
  pendingSends: { clearEnvironment: harness.clearPendingSends },
}));
vi.mock("../state/use-composer-drafts", () => ({
  clearComposerDraftsEnvironment: harness.clearDrafts,
}));
vi.mock("../state/thread-composer-error", () => ({
  clearThreadComposerErrorsForEnvironment: harness.clearComposerErrors,
}));

import * as EnvironmentOwnedDataCleanup from "./environment-owned-data-cleanup";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

describe("EnvironmentOwnedDataCleanup", () => {
  it.effect("waits for the other clears and logs a bounded warning when one rejects", () => {
    const warnings: Array<unknown> = [];
    let releaseDrafts = () => {};
    let draftsCleared = false;
    // The drafts clear finishes only after the outbox failure is logged.
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
      releaseDrafts();
    });
    return Effect.gen(function* () {
      harness.clearPendingSends.mockResolvedValue(undefined);
      harness.clearRecentShortcuts.mockResolvedValue(undefined);
      harness.clearOutbox.mockRejectedValue(new Error("Some queued messages could not be read."));
      harness.clearDrafts.mockImplementation(() =>
        new Promise<void>((resolve) => {
          releaseDrafts = resolve;
        }).then(() => {
          // Their receipts go last: without them, missing drafts were never here.
          expect(harness.removeItemSync).not.toHaveBeenCalled();
          draftsCleared = true;
        }),
      );

      const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
      yield* cleanup.clear(ENVIRONMENT_ID);

      expect(draftsCleared).toBe(true);
      expect(harness.removeItemSync).toHaveBeenCalledExactlyOnceWith(
        "sshcode:draft-receipts:v1:environment-1",
      );
      expect(harness.clearRecentShortcuts).toHaveBeenCalledWith(ENVIRONMENT_ID);
      expect(harness.clearComposerErrors).toHaveBeenCalledWith(ENVIRONMENT_ID);
      expect(warnings).toEqual([
        [
          "Could not clear mobile environment-owned data.",
          {
            environmentId: ENVIRONMENT_ID,
            operation: "outbox",
            errorType: "error",
            errorName: "Error",
            stack: expect.any(String),
          },
        ],
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          EnvironmentOwnedDataCleanup.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });
});
