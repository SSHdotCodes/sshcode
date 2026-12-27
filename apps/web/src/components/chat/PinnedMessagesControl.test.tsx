// @vitest-environment jsdom
import { pendingThreadSearchJumpAtom } from "@t3tools/client-runtime/state/thread-search";
import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { PinnedMessagesControl } from "./PinnedMessagesControl";

vi.mock("../../hooks/useSettings", () => ({ useEnvironmentSettings: () => "12h" }));

it("opens a pinned reply from an archived chat outside the sidebar list", async () => {
  const environmentId = EnvironmentId.make("other");
  const projection = makeThreadProjectionFixture();
  const messageId = MessageId.make("receipt");
  const thread = {
    ...projection.thread,
    archivedAt: projection.updatedAt,
    pinnedMessages: [{ messageId, pinnedAt: projection.updatedAt, preview: "Shipment receipt" }],
  };
  using _row = vi
    .spyOn(environmentThreadShells, "threadShellAtom")
    .mockReturnValue(Atom.make(null));
  using _details = vi
    .spyOn(environmentThreadDetails, "threadAtom")
    .mockReturnValue(Atom.make({ environmentId, projection: { ...projection, thread } }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <AppAtomRegistryProvider>
          <PinnedMessagesControl environmentId={environmentId} threadId={thread.id} />
        </AppAtomRegistryProvider>,
      ),
    );
    const pins = host.querySelector<HTMLButtonElement>('button[aria-label="1 pinned message"]');
    expect(pins).not.toBeNull();
    await act(async () => pins!.click());
    const receipt = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Shipment receipt"),
    );
    await act(async () => receipt!.click());
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toMatchObject({
      environmentId,
      threadId: thread.id,
      messageId,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
    vi.unstubAllGlobals();
  }
});
