// @vitest-environment jsdom
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pendingThreadSearchJumpAtom } from "@t3tools/client-runtime/state/thread-search";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { KeptChatPane } from "./KeptChatPane";
import { useThreadSearchJump } from "./useThreadSearchJump";

it("reveals a selection made in Settings when a busy chat is shown again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const thread = scopeThreadRef(EnvironmentId.make("desk"), ThreadId.make("reports"));
  const count = Atom.make(0).pipe(Atom.keepAlive);
  const host = document.createElement("div");
  const root = createRoot(host);
  function Chat() {
    const [message, setMessage] = useState("latest");
    const replies = useAtomValue(count);
    useThreadSearchJump(thread, (item) => setMessage(String(item.messageId)));
    return (
      <div>
        {message} {replies}
      </div>
    );
  }
  const chat = <Chat />;
  const show = (hidden: boolean) =>
    act(async () =>
      root.render(
        <AppAtomRegistryProvider>
          <KeptChatPane hidden={hidden}>{chat}</KeptChatPane>
        </AppAtomRegistryProvider>,
      ),
    );
  const match = {
    ...thread,
    projectId: ProjectId.make("work"),
    messageId: MessageId.make("morning"),
    source: "user" as const,
    messageCreatedAt: null,
    snippet: "",
  };
  try {
    await show(false);
    await act(async () => appAtomRegistry.set(count, 1));
    expect(host.textContent).toBe("latest 1");
    await show(true);
    appAtomRegistry.set(pendingThreadSearchJumpAtom, match);
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toEqual(match);
    await show(false);
    expect(host.textContent).toBe("morning 1");
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toBeNull();
    await act(async () =>
      appAtomRegistry.set(pendingThreadSearchJumpAtom, {
        ...match,
        messageId: MessageId.make("evening"),
      }),
    );
    expect(host.textContent).toBe("evening 1");

    const other = { ...match, environmentId: EnvironmentId.make("laptop") };
    await act(async () => appAtomRegistry.set(pendingThreadSearchJumpAtom, other));
    expect(host.textContent).toBe("evening 1");
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toEqual(other);
  } finally {
    await act(async () => root.unmount());
    appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
    vi.unstubAllGlobals();
  }
});
