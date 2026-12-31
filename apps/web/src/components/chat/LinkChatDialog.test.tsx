// @vitest-environment jsdom
import { ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { TooltipProvider } from "../ui/tooltip";
import { LinkChatDialog } from "./LinkChatDialog";

const source = makeThreadFixture({ title: "Launch", worktreePath: "/repo" });
const peer = makeThreadFixture({
  id: ThreadId.make("second"),
  title: "Check design",
  worktreePath: "/scratch/generated-folder",
});
const link = vi.fn(() => new Promise(() => {}));
vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make([]);
  return { serverEnvironment: { providersValueAtom: () => providers, threadLinksCommand: {} } };
});
vi.mock("~/state/entities", () => ({
  useProjects: () => [],
  useThreadShells: () => [source, peer],
  useServerConfigs: () =>
    new Map([[source.environmentId, { environment: {}, scratchWorkspaceRoot: "/scratch" }]]),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => link }));
vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
  usePrivacyMode: () => false,
}));

let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations ??= () => [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <TooltipProvider>
        <LinkChatDialog source={source} onClose={() => {}} />
      </TooltipProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function button(text: string) {
  return [...document.querySelectorAll("button")].find((element) =>
    element.textContent?.trim().startsWith(text),
  )!;
}
function search(value: string) {
  const input = document.querySelector('input[aria-label="Search chats"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("finds a chat without a project and keeps its own folder distinct from the project", async () => {
  expect(document.body.textContent).not.toContain("generated-folder");
  search("no project");
  act(() => button("Check design").click());
  expect(document.body.textContent).not.toContain("generated-folder");
  expect(document.body.textContent).toContain("/repo");
  const choices = document.querySelectorAll<HTMLInputElement>('input[name="link-workspace"]');
  act(() => choices[1]!.click());
  await act(async () => button("Link").click());
  expect(link).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ workspaceThreadId: peer.id }) }),
  );
});

it("cannot link a previous selection hidden by a different search", async () => {
  act(() => button("Check design").click());
  search("unrelated");
  expect(document.body.textContent).toContain("No matching chats");
  await act(async () => button("Link").click());
  expect(link).not.toHaveBeenCalled();
  search("design");
  act(() => button("Check design").click());
  await act(async () => button("Link").click());
  expect(link).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ peerThreadId: peer.id }) }),
  );
});

it("returns the keyboard to the chat that opened Link after success", async () => {
  await act(async () => root.render(null));
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  await act(async () =>
    root.render(
      <TooltipProvider>
        <LinkChatDialog source={source} onClose={() => root.render(null)} />
      </TooltipProvider>,
    ),
  );
  act(() => button("Check design").click());
  link.mockResolvedValueOnce({ _tag: "Success" });
  await act(async () => {
    button("Link").focus();
    button("Link").click();
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
});
