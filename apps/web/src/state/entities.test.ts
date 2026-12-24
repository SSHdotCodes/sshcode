import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { loadProjectThreadShells, resolveThreadDetailRef } from "./entities";
import { environmentShell } from "./shell";
import { projectWorkShells, threadFamilies } from "./threads";

const threadRef = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make("thread-1"));

it("uses the available project shells when loading omitted chats is interrupted", async () => {
  const available = makeThreadFixture();
  const state = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    generation: 1,
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [],
      threads: [available.source],
      archivedThreads: [],
      idleAppOwnedSubagentsOmitted: true as const,
    }),
  });
  using _shell = vi.spyOn(environmentShell, "stateValueAtom").mockReturnValue(state);
  using _family = vi
    .spyOn(threadFamilies, "projectsFamilyAtom")
    .mockReturnValue(Atom.make(AsyncResult.failure<never>(Cause.interrupt())));
  using _picker = vi
    .spyOn(projectWorkShells, "threadShellsForProjectRefsAtom")
    .mockReturnValue(Atom.make([available]));

  await expect(
    loadProjectThreadShells({
      environmentId: available.environmentId,
      projectId: available.projectId,
    }),
  ).resolves.toEqual([available]);
});

describe("resolveThreadDetailRef", () => {
  it("does not subscribe to a reserved draft thread before it enters the shell index", () => {
    expect(
      resolveThreadDetailRef(threadRef, {
        shellExists: false,
        waitForShell: true,
      }),
    ).toBeNull();
  });

  it("subscribes once the reserved draft thread enters the shell index", () => {
    expect(
      resolveThreadDetailRef(threadRef, {
        shellExists: true,
        waitForShell: true,
      }),
    ).toBe(threadRef);
  });

  it("keeps direct server-thread lookups enabled when the shell has not loaded it", () => {
    expect(
      resolveThreadDetailRef(threadRef, {
        shellExists: false,
        waitForShell: false,
      }),
    ).toBe(threadRef);
  });
});
