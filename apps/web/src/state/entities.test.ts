import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { loadProjectThreadShells, readSubagentCount, resolveThreadDetailRef } from "./entities";
import { environmentShell } from "./shell";
import { environmentThreadDetails, projectWorkShells, threadFamilies } from "./threads";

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

it("counts a chat's subagents beyond the turns that are loaded", () => {
  const lead = makeThreadFixture();
  const ref = scopeThreadRef(lead.environmentId, lead.id);
  const child = (id: string) => ({
    ...lead.source,
    id: ThreadId.make(id),
    lineage: { ...lead.source.lineage, parentThreadId: lead.id },
  });
  using _detail = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
    Atom.make({
      projection: { subagents: [{ childThreadId: "newest" }, { childThreadId: null }] },
    }) as never,
  );
  const family = Atom.make(
    AsyncResult.success({
      snapshotSequence: 1,
      threads: [lead.source, child("newest"), child("finished")],
      olderFinishedIds: [ThreadId.make("old")],
      remoteFinishedIds: [ThreadId.make("newest"), ThreadId.make("on tower")],
    }),
  );
  using _family = vi.spyOn(threadFamilies, "familyAtom").mockReturnValue(family as never);
  // Opening a menu reads nothing from the computer: it says what is here.
  expect(readSubagentCount(ref)).toBe(1);
  const release = appAtomRegistry.mount(family);
  expect(readSubagentCount(ref)).toBe(4);
  release();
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
