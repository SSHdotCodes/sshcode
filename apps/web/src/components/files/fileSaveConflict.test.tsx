import {
  EnvironmentId,
  ProjectReadFileError,
  type ProjectReadFileResult,
  ProjectWriteFileError,
  type ProjectWriteFileInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("computer");
const path = "notes.md";

/** The computer's side: a file others write too, and a save that checks what it builds on. */
const computer = vi.hoisted(() => ({
  /** Null once the file is gone. */
  disk: "" as string | null,
  namesRevisions: true,
  writes: 0,
  /** Whether reads fail, and the save during which they start to. */
  offline: false,
  offlineFrom: 0,
  /** The save with this number is lost with the connection, once the test lets go of it. */
  lost: null as null | { write: number; gone: Promise<void> },
  restoreRace: false,
}));
const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  closeToast: vi.fn(),
  readFile: null as unknown,
  readWithRevision: null as unknown,
  optimisticFile: null as unknown,
}));
vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    readFile: ({ input }: { input: { includeTruncatedRevision?: boolean } }) =>
      input.includeTruncatedRevision ? mocks.readWithRevision : mocks.readFile,
    optimisticFile: () => mocks.optimisticFile,
    writeFile: {},
  },
}));
vi.mock("~/state/environments", () => ({ useConnectedEnvironmentIds: () => ["computer"] }));
vi.mock("~/state/filesystem", () => ({}));
vi.mock("~/state/queries", () => ({}));
vi.mock("~/state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("~/components/ui/toast", async () => ({
  stackedThreadToast: (await import("~/components/ui/toastHelpers")).stackedThreadToast,
  toastManager: { add: mocks.addToast, close: mocks.closeToast },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand:
    () =>
    async ({ input }: { input: ProjectWriteFileInput }) => {
      computer.writes += 1;
      if (computer.lost?.write === computer.writes) {
        await computer.lost.gone;
        return AsyncResult.failure(Cause.fail(new Error("The connection was lost.")));
      }
      // A read sent now meets the same outage.
      computer.offline = computer.offlineFrom === computer.writes;
      if (computer.restoreRace && computer.writes === 2) computer.disk = "restored by agent\n";
      if (
        (input.createOnly && computer.disk !== null && computer.disk !== input.contents) ||
        (input.ifRevision !== undefined && input.ifRevision !== `rev:${computer.disk}`)
      )
        return AsyncResult.failure(
          Cause.fail(new ProjectWriteFileError({ ...input, failure: "file_changed" })),
        );
      computer.disk = input.contents;
      return AsyncResult.success({
        relativePath: input.relativePath,
        ...(computer.namesRevisions ? { revision: `rev:${input.contents}` } : {}),
      });
    },
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  getProjectFileContents,
  getUnsavedProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";
import { useFileSaveCoordinator } from "./useFileSaveCoordinator";

let renderer: ReactTestRenderer | null = null;
let unmountQuery = () => {};
const pending = vi.fn();

function Edit(_props: { edit: (contents: string) => void }) {
  return null;
}

function Surface() {
  const coordinator = useFileSaveCoordinator({
    environmentId,
    cwd: "/repo",
    relativePath: path,
    onPendingChange: pending,
  });
  return (
    <Edit
      edit={(contents) => {
        setProjectFileQueryData(environmentId, "/repo", path, contents);
        coordinator.change(contents);
      }}
    />
  );
}
const type = (contents: string) =>
  (renderer!.root.findByType(Edit).props.edit as (contents: string) => void)(contents);
const shown = () => getProjectFileContents(environmentId, "/repo", path);
const settle = () => act(() => vi.advanceTimersByTimeAsync(2_000));
const answer = async (which: "Keep my edit" | "Use the other change") => {
  const toast = mocks.addToast.mock.lastCall![0];
  const button = [toast.actionProps, toast.data.secondaryActionProps].find(
    (props) => props.children === which,
  );
  button.onClick();
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  mocks.addToast.mockReset().mockReturnValue("toast");
  mocks.closeToast.mockReset();
  pending.mockReset();
  computer.disk = "one\ntwo\nthree\nfour\n";
  computer.namesRevisions = true;
  computer.writes = 0;
  computer.lost = null;
  computer.restoreRace = false;
  computer.offline = false;
  computer.offlineFrom = 0;
  mocks.optimisticFile = Atom.make(null);
  const read = (includeTruncatedRevision: boolean) =>
    Atom.make(
      Effect.suspend(() => {
        if (computer.offline) return Effect.die(new Error("The connection was lost."));
        if (computer.disk === null || computer.disk.includes("\0"))
          return Effect.fail(
            new ProjectReadFileError({
              cwd: "/repo",
              relativePath: path,
              failure: computer.disk === null ? "operation_failed" : "binary_file",
            }),
          );
        return Effect.succeed<ProjectReadFileResult>({
          relativePath: path,
          contents: computer.disk.slice(0, 1024 * 1024),
          byteLength: computer.disk.length,
          truncated: computer.disk.length > 1024 * 1024,
          ...(computer.namesRevisions &&
          (includeTruncatedRevision || computer.disk.length <= 1024 * 1024)
            ? { revision: `rev:${computer.disk}` }
            : {}),
        });
      }),
    );
  mocks.readFile = read(false);
  mocks.readWithRevision = read(true);
  unmountQuery = appAtomRegistry.mount(mocks.readFile as Atom.Atom<unknown>);
  await act(async () => {
    renderer = create(<Surface />);
  });
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  await vi.runAllTimersAsync();
  unmountQuery();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps what an agent changed in a file the person has open and edits", async () => {
  computer.disk = "one\ntwo\nthree\nFOUR\n";
  type("one!\ntwo\nthree\nfour\n");
  await settle();
  expect(computer.disk).toBe("one!\ntwo\nthree\nFOUR\n");
  expect(shown()).toBe(computer.disk);
  expect(pending).toHaveBeenLastCalledWith(path, false);
  expect(mocks.addToast).not.toHaveBeenCalled();

  // The next edit builds on that, also when the agent went on meanwhile.
  computer.disk = "one!\ntwo\nthree\nFOUR\nfive\n";
  type("one!!\ntwo\nthree\nFOUR\n");
  await settle();
  expect(computer.disk).toBe("one!!\ntwo\nthree\nFOUR\nfive\n");
});

it("saves an edit made while the one before it was being saved", async () => {
  type("a\n");
  await act(() => vi.advanceTimersByTimeAsync(500));
  type("ab\n");
  await settle();
  expect(computer.disk).toBe("ab\n");
  expect(computer.writes).toBe(2);
  expect(mocks.addToast).not.toHaveBeenCalled();
});

it("asks once when both changed the same line, and saves what the person keeps", async () => {
  computer.disk = "agent\ntwo\nthree\nfour\n";
  type("mine\ntwo\nthree\nfour\n");
  await settle();
  type("mine!\ntwo\nthree\nfour\n");
  await settle();
  expect(computer.disk).toBe("agent\ntwo\nthree\nfour\n");
  expect(shown()).toBe("mine!\ntwo\nthree\nfour\n");
  expect(mocks.addToast).toHaveBeenCalledOnce();

  // Closing the file keeps the question and the edit.
  await act(async () => renderer!.unmount());
  renderer = null;
  await settle();
  expect(computer.disk).toBe("agent\ntwo\nthree\nfour\n");
  await answer("Keep my edit");
  expect(computer.disk).toBe("mine!\ntwo\nthree\nfour\n");
  expect(getUnsavedProjectFileQueryData(environmentId, "/repo", path)).toBeNull();
});

it("keeps the agent's changes elsewhere in the file when the person keeps their edit", async () => {
  computer.disk = "header\none\nagent\nthree\nFOUR\n";
  type("one\nmine\nthree\nfour\n");
  await settle();
  await answer("Keep my edit");
  expect(computer.disk).toBe("header\none\nmine\nthree\nFOUR\n");
  expect(shown()).toBe(computer.disk);
  expect(pending).toHaveBeenLastCalledWith(path, false);
});

it("shows the other change when the person takes it, and never saves the edit later", async () => {
  computer.disk = "agent\n";
  type("mine\ntwo\nthree\nfour\n");
  await settle();
  await answer("Use the other change");
  expect(shown()).toBe("agent\n");
  expect(pending).toHaveBeenLastCalledWith(path, false);
  await act(async () => renderer!.unmount());
  renderer = null;
  await settle();
  expect(computer.disk).toBe("agent\n");
  expect(computer.writes).toBe(1);
});

it("takes the other change only on the conflicting lines, even after closing the file", async () => {
  computer.disk = "agent\ntwo\nthree\nfour\n";
  type("mine\nTWO\nthree\nFOUR\n");
  await settle();
  await act(async () => renderer!.unmount());
  renderer = null;
  await settle();
  await answer("Use the other change");
  expect(computer.disk).toBe("agent\nTWO\nthree\nFOUR\n");
  expect(getUnsavedProjectFileQueryData(environmentId, "/repo", path)).toBeNull();
  expect(pending).toHaveBeenLastCalledWith(path, false);
});

it("asks about a later collision before saving the edits outside the first conflict", async () => {
  computer.disk = "agent\ntwo\nthree\nfour\n";
  type("mine\ntwo\nthree\nFOUR\n");
  await settle();
  computer.disk = "agent\ntwo\nthree\nlater\n";
  await answer("Use the other change");
  expect(computer.disk).toBe("agent\ntwo\nthree\nlater\n");
  expect(shown()).toBe("agent\ntwo\nthree\nFOUR\n");
  expect(mocks.addToast).toHaveBeenCalledTimes(2);
  await answer("Keep my edit");
  expect(computer.disk).toBe("agent\ntwo\nthree\nFOUR\n");
  expect(shown()).toBe(computer.disk);
});

it.each(["agent\n", null])(
  "asks again if %j is replaced while the question is open",
  async (initial) => {
    computer.disk = initial;
    type("mine\n");
    await settle();
    expect(mocks.addToast).toHaveBeenCalledOnce();
    computer.disk = "replacement\n";
    await answer("Keep my edit");
    expect(computer.disk).toBe("replacement\n");
    expect(shown()).toBe("mine\n");
    expect(mocks.addToast).toHaveBeenCalledTimes(2);
    await answer("Keep my edit");
    expect(computer.disk).toBe("mine\n");
  },
);

it("keeps an unrelated agent edit made after the question was asked", async () => {
  computer.disk = "agent\ntwo\nthree\nfour\n";
  type("mine\ntwo\nthree\nfour\n");
  await settle();
  computer.disk += "five\n";
  await answer("Keep my edit");
  expect(computer.disk).toBe("mine\ntwo\nthree\nfour\nfive\n");
  expect(mocks.addToast).toHaveBeenCalledOnce();
});

it("does not treat a binary replacement as a deletion", async () => {
  computer.disk = "\0binary";
  type("mine\n");
  await settle();
  expect(mocks.addToast).not.toHaveBeenCalled();
  expect(shown()).toBe("mine\n");
  expect(computer.disk).toBe("\0binary");
});

it("asks again if the last byte outside a long preview changed before keeping the edit", async () => {
  const prefix = "a".repeat(1024 * 1024);
  computer.disk = prefix + "b";
  type("mine\n");
  await settle();
  computer.disk = prefix + "c";
  await answer("Keep my edit");
  expect(computer.disk?.slice(-1)).toBe("c");
  expect(mocks.addToast).toHaveBeenCalledTimes(2);
  await answer("Keep my edit");
  expect(computer.disk).toBe("mine\n");
});

it("asks again if a very long file was replaced while the question was open", async () => {
  computer.disk = "a".repeat(1024 * 1024 + 1);
  type("mine\n");
  await settle();
  computer.disk = "agent\n";
  await answer("Keep my edit");
  expect(computer.disk).toBe("agent\n");
  expect(mocks.addToast).toHaveBeenCalledTimes(2);
});

it("does not recreate a deleted file blindly when the computer goes away", async () => {
  computer.disk = null;
  type("mine\n");
  await settle();
  computer.offline = true;
  await answer("Keep my edit");
  expect(computer.writes).toBe(1);
  expect(shown()).toBe("mine\n");
});

it("keeps a replacement made while a restore is on its way to the computer", async () => {
  computer.disk = null;
  computer.restoreRace = true;
  type("mine\n");
  await settle();
  await answer("Keep my edit");
  expect(computer.disk).toBe("restored by agent\n");
  expect(shown()).toBe("mine\n");
  expect(mocks.addToast).toHaveBeenCalledTimes(2);
  await answer("Use the other change");
  expect(shown()).toBe("restored by agent\n");
});

it("saves as before on a computer that does not name revisions", async () => {
  await act(async () => renderer!.unmount());
  computer.namesRevisions = false;
  appAtomRegistry.refresh(mocks.readFile as Atom.Atom<unknown>);
  await act(async () => {
    renderer = create(<Surface />);
  });
  type("a\n");
  await settle();
  type("ab\n");
  await settle();
  expect(computer.disk).toBe("ab\n");
});

it("keeps an agent's change when the file closes while saving both changes fails once", async () => {
  let lose = () => {};
  const gone = new Promise<void>((resolve) => (lose = resolve));
  // The first save meets the agent's change; the second one carries both.
  computer.lost = { write: 2, gone };
  computer.disk = "one\ntwo\nthree\nFOUR\n";
  type("one!\ntwo\nthree\nfour\n");
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(computer.writes).toBe(2);
  await act(async () => renderer!.unmount());
  renderer = null;
  lose();
  await settle();
  expect(computer.disk).toBe("one!\ntwo\nthree\nFOUR\n");
});

it("never replays a reopened file's draft over an agent edit after the first editor saved it", async () => {
  let lose = () => {};
  const gone = new Promise<void>((resolve) => (lose = resolve));
  computer.lost = { write: 1, gone };
  type("mine\n");
  await act(() => vi.advanceTimersByTimeAsync(500));
  await act(async () => renderer!.unmount());
  await act(async () => {
    renderer = create(<Surface />);
  });
  // The closing editor retries while the reopened one waits for a pause in typing.
  lose();
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(computer.disk).toBe("mine\n");
  computer.disk = "agent\n";
  await settle();
  expect(computer.disk).toBe("agent\n");
  expect(computer.writes).toBe(2);
});

it("takes the question back once the edit fits beside the other change after all", async () => {
  computer.disk = "agent\ntwo\nthree\nfour\n";
  type("mine\ntwo\nthree\nfour\n");
  await settle();
  expect(mocks.addToast).toHaveBeenCalledOnce();
  expect(mocks.closeToast).not.toHaveBeenCalled();
  // The person puts the first line back and edits another one.
  type("one\ntwo\nthree\nfour!\n");
  await settle();
  expect(computer.disk).toBe("agent\ntwo\nthree\nfour!\n");
  expect(mocks.closeToast).toHaveBeenCalledWith("toast");
});

it("says that the file is gone when it was deleted, and saves the edit only when asked", async () => {
  computer.disk = null;
  type("mine\ntwo\nthree\nfour\n");
  await settle();
  expect(computer.disk).toBeNull();
  const toast = mocks.addToast.mock.lastCall![0];
  expect(toast.title).toBe("notes.md was deleted or moved while you edited it");
  expect(toast.description).not.toContain("same lines");
  toast.actionProps.onClick();
  await settle();
  expect(computer.disk).toBe("mine\ntwo\nthree\nfour\n");
});

it("does not ask when it only could not read the other change", async () => {
  computer.disk = "one\ntwo\nthree\nFOUR\n";
  computer.offlineFrom = 1;
  type("one!\ntwo\nthree\nfour\n");
  await settle();
  expect(mocks.addToast).not.toHaveBeenCalled();
  // The next save, such as the one after a reconnect, brings both changes together.
  computer.offline = false;
  type("one!!\ntwo\nthree\nfour\n");
  await settle();
  expect(computer.disk).toBe("one!!\ntwo\nthree\nFOUR\n");
});

it("follows agent edits after losing the connection just after a save", async () => {
  computer.offlineFrom = 1;
  type("mine\n");
  await settle();
  expect(computer.disk).toBe("mine\n");
  expect(shown()).toBe("mine\n");
  expect(pending).toHaveBeenLastCalledWith(path, false);

  computer.offline = false;
  computer.disk = "agent\n";
  appAtomRegistry.refresh(mocks.readFile as Atom.Atom<unknown>);
  await settle();
  expect(shown()).toBe("agent\n");
  type("agent!\n");
  await settle();
  expect(computer.disk).toBe("agent!\n");
  expect(mocks.addToast).not.toHaveBeenCalled();
});
