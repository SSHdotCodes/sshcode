// @vitest-environment jsdom
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const computers = vi.hoisted(() => ({
  lists: new Map<string, unknown>(),
  phases: new Map<string, string>(),
}));
vi.mock("@t3tools/client-runtime/state/pull-requests", async (importOriginal) => {
  const original = await importOriginal<object>();
  return {
    ...original,
    createPullRequestEnvironmentAtoms: () => ({
      list: ({ environmentId }: { environmentId: string }) => computers.lists.get(environmentId),
    }),
    createLinkedPullRequestSummaryAtomFamily: () => null,
    createPullRequestStackAtomFamily: () => null,
  };
});
vi.mock("./presentation", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await importOriginal<object>()),
    environmentPresentations: {
      presentationsAtom: Atom.make(
        new Map([
          [
            "Orchard",
            {
              entry: { target: { _tag: "PrimaryConnectionTarget", label: "Orchard" } },
              serverConfig: { environment: { label: "Garden" } },
            },
          ],
        ]),
      ),
      presentationAtom: Atom.family((environmentId: string) =>
        Atom.make(() => ({
          entry: { target: { label: environmentId } },
          connection: { phase: computers.phases.get(environmentId) },
        })),
      ),
    },
  };
});

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../hooks/useSettings";
import { type MergedPullRequestListView, usePullRequestList } from "./pullRequests";

const setHideNames = (screenRecordingPrivacy: boolean) =>
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setHideNames(false);
});
afterEach(() => {
  vi.unstubAllGlobals();
  __resetClientSettingsPersistenceForTests();
});

const input = { state: "open", involvement: "all", limit: 99 } as const;

async function read(computer: string, phase: string) {
  computers.lists.set(
    "Mac",
    Atom.make(
      AsyncResult.success<PullRequestListResult>({
        viewers: {},
        providers: [],
        entries: [],
        errors: [],
        truncated: false,
        nextCursors: {},
      }),
    ),
  );
  // What a query gives while its computer is not there: it starts when the computer is back.
  computers.lists.set(computer, Atom.make(AsyncResult.initial(true)));
  computers.phases.set("Mac", "connected").set(computer, phase);
  const targets = ["Mac", computer].map((id) => ({ environmentId: EnvironmentId.make(id), input }));
  let view: MergedPullRequestListView | undefined;
  const Probe = () => {
    view = usePullRequestList(targets);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => root.unmount());
  return view!;
}

it("does not keep the whole list waiting for a computer that is switched off", async () => {
  const starting = await read("Studio", "connecting");
  expect(starting.isPending).toBe(true);
  expect(starting.error).toBeNull();

  const away = await read("Tower", "reconnecting");
  expect(away.isPending).toBe(false);
  expect(away.error).toBe("Tower is not connected.");
  expect(away.data?.entries).toEqual([]);
});

it("uses the last name reported by a computer that is away", async () => {
  expect((await read("Orchard", "reconnecting")).error).toBe("Garden is not connected.");
});

it("does not say the name of a computer that is away while names are hidden", async () => {
  setHideNames(true);
  const away = await read("Living room Mac", "reconnecting");
  expect(away.error).toMatch(/^Computer \w+ is not connected\.$/);
});
