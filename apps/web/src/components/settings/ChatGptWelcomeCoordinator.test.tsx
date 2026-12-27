// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const presentation = {
    connection: { phase: "connected" },
    entry: { target: { _tag: "PrimaryConnectionTarget", label: "Old Studio" } },
    serverConfig: {
      environment: { label: "Studio Mac" },
      providers: [
        {
          instanceId: "codex",
          displayName: "Codex",
          auth: { status: "authenticated", subscriptionSharing: true, email: "me@example.com" },
        },
      ],
    },
  };
  return {
    environmentPresentations: { presentationsAtom: Atom.make(new Map([["mac", presentation]])) },
  };
});
vi.mock("./ChatGptUsageButton", () => ({ ChatGptUsageButton: () => null }));

import { ChatGptWelcomeCoordinator } from "./ChatGptWelcomeCoordinator";

it("keeps naming the account and computer while the welcome fades out", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  // A fade that is still running, which is what keeps a closing dialog on screen.
  Element.prototype.getAnimations = () => [
    { finished: new Promise<Animation>(() => undefined) } as Animation,
  ];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() => root.render(<ChatGptWelcomeCoordinator />));
  const dialog = document.querySelector("[role=dialog]")!;
  expect(dialog.textContent).toContain("Codex on Studio Mac");

  const next = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent === "Continue",
  )!;
  await act(async () => next.click());

  expect(dialog.isConnected).toBe(true);
  expect(dialog.textContent).toContain("Codex on Studio Mac");
  await act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  vi.unstubAllGlobals();
});
