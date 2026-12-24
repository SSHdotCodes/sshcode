import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { waitForScratchFolder } from "./useScratchProject";

type Presentation = {
  readonly connection: { readonly phase: string };
  readonly serverConfig: { readonly scratchWorkspaceRoot: string } | null;
};
const store = vi.hoisted(() => ({
  presentationsAtom: undefined as unknown as Atom.Writable<ReadonlyMap<string, Presentation>>,
  projectsAtom: undefined as unknown as Atom.Writable<ReadonlyArray<EnvironmentProject>>,
}));
vi.mock("~/state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  store.presentationsAtom = Atom.keepAlive(Atom.make<ReadonlyMap<string, Presentation>>(new Map()));
  return { environmentPresentations: { presentationsAtom: store.presentationsAtom } };
});
vi.mock("~/state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  store.projectsAtom = Atom.keepAlive(Atom.make<ReadonlyArray<EnvironmentProject>>([]));
  return {
    environmentProjects: { projectsAtom: store.projectsAtom },
    projectEnvironment: {},
  };
});
vi.mock("~/state/entities", async () => {
  const { appAtomRegistry } = await import("~/rpc/atomRegistry");
  return { readProjects: () => appAtomRegistry.get(store.projectsAtom) };
});

const mac = EnvironmentId.make("mac");
const show = (phase: string, scratchWorkspaceRoot?: string) =>
  appAtomRegistry.set(
    store.presentationsAtom,
    new Map([
      [
        mac,
        {
          connection: { phase },
          serverConfig: scratchWorkspaceRoot === undefined ? null : { scratchWorkspaceRoot },
        },
      ],
    ]),
  );
const follow = (wait: Promise<boolean>) => {
  const result: { ready?: boolean } = {};
  void wait.then((ready) => {
    result.ready = ready;
  });
  return result;
};
const settle = () => new Promise<void>((resolve) => setTimeout(resolve));

beforeEach(() => {
  appAtomRegistry.set(store.projectsAtom, []);
  show("connecting");
});

it("opens from the saved list when it arrives, before the server is up", async () => {
  const known = follow(waitForScratchFolder(mac, true));
  const live = follow(waitForScratchFolder(mac));
  await settle();
  expect(known.ready).toBeUndefined();

  // Only the project list changes; the connection stays as it was.
  appAtomRegistry.set(store.projectsAtom, [
    { environmentId: mac, isScratch: true } as unknown as EnvironmentProject,
  ]);
  await settle();
  expect(known.ready).toBe(true);
  expect(live.ready).toBeUndefined();

  show("connected", "/scratch");
  await settle();
  expect(live.ready).toBe(true);
});

it("gives up when the computer stops starting", async () => {
  const known = follow(waitForScratchFolder(mac, true));
  show("offline");
  await settle();
  expect(known.ready).toBe(false);
});
