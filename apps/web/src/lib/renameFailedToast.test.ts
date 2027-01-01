import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  toasts: [] as Array<{ id: string; title: string; description: string }>,
  shells: new Map<string, unknown>(),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title: string; description: string }) => {
      const id = `toast-${mocks.toasts.length + 1}`;
      mocks.toasts.push({ ...toast, id });
      return id;
    },
    close: (id: string) => {
      mocks.toasts = mocks.toasts.filter((toast) => toast.id !== id);
    },
  },
}));
vi.mock("../state/threads", () => ({
  environmentThreadShells: {
    threadShellAtom: (ref: { threadId: string }) => mocks.shells.get(ref.threadId),
  },
}));

import { appAtomRegistry } from "../rpc/atomRegistry";
import { renameOrOfferAgain } from "./renameFailedToast";

beforeEach(() => {
  mocks.toasts = [];
});

it("takes the notice about a title away once the computer shows it after all", async () => {
  const shell = Atom.make<{ title: string } | null>({ title: "Old" }).pipe(Atom.keepAlive);
  mocks.shells.set("chat", shell);
  const rename = async () => AsyncResult.failure(Cause.interrupt());
  await renameOrOfferAgain(rename, {
    environmentId: EnvironmentId.make("mac"),
    input: { threadId: ThreadId.make("chat"), title: "New", expectedTitle: "Old" },
  });
  expect(mocks.toasts.map((toast) => toast.description)).toEqual(["New"]);
  // Something else about the chat changed. The typed title is still not there.
  appAtomRegistry.set(shell, { title: "Older" });
  await Promise.resolve();
  expect(mocks.toasts).toHaveLength(1);
  appAtomRegistry.set(shell, { title: "New" });
  await vi.waitFor(() => expect(mocks.toasts).toEqual([]));
});
