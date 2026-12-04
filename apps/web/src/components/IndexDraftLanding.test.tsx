// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { IndexDraftLanding } from "../routes/_chat.index";

const landing = vi.hoisted(() => ({
  location: { pathname: "/" },
  openScratch: vi.fn<() => Promise<{ environmentId: string; id: string }>>(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({ state: { location: landing.location } }),
}));
vi.mock("../state/entities", () => ({
  useProjects: () => [],
  useThreadShells: () => [],
  useAllEnvironmentShellsBootstrapped: () => true,
  useEnvironmentShellLoaded: () => true,
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => "mac",
  usePrimaryEnvironmentPending: () => false,
}));
vi.mock("../hooks/useScratchProject", () => ({
  landingReady: () => true,
  useScratchProject: () => ({
    newChatScratchEnvironmentId: () => "mac",
    openScratchProject: landing.openScratch,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => () => {
    landing.location.pathname = "/draft/new";
    return Promise.resolve({ draftId: "new" });
  },
}));

it.each([
  ["/", "/draft/new"],
  ["/mac/selected-chat", "/mac/selected-chat"],
])("finishes opening Scratch after navigation to %s", async (path, expected) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let finishOpeningScratch!: () => void;
  landing.location.pathname = "/";
  landing.openScratch.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        finishOpeningScratch = () => resolve({ environmentId: "mac", id: "scratch" });
      }),
  );
  try {
    await act(async () => root.render(<IndexDraftLanding />));
    expect(landing.openScratch).toHaveBeenCalledOnce();
    landing.location.pathname = path;
    await act(async () => finishOpeningScratch());
    expect(landing.location.pathname).toBe(expected);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
