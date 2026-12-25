// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "~/state/environments";

const state = vi.hoisted(() => ({
  command: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("~/connection/catalog", () => ({
  environmentCatalog: { reorderRoutes: "reorder", removeRoute: "remove" },
}));
vi.mock("~/confirmDialog", () => ({ requestConfirmDialog: async () => true }));
vi.mock("~/state/session", () => ({ usePreparedConnection: () => Option.none() }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (input: unknown) => state.command(command, input),
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));

import { EnvironmentRoutesList } from "./EnvironmentRoutesList";

const environmentId = EnvironmentId.make("workstation");
const route = (id: string, host: string) => ({
  target: {
    _tag: "BearerConnectionTarget",
    environmentId,
    label: "Workstation",
    connectionId: id,
    httpBaseUrl: `http://${host}`,
    wsBaseUrl: `ws://${host}`,
  },
  profile: Option.none(),
});
const environment = {
  environmentId,
  label: "Workstation",
  connection: { phase: "available" },
  entry: {
    ...route("home", "192.168.0.2:3000"),
    alternateRoutes: [route("away", "100.64.0.2:3000")],
    enabled: true,
  },
} as unknown as EnvironmentPresentation;

let root: Root;
let container: HTMLElement;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root.render(<EnvironmentRoutesList environment={environment} onAddRoute={() => {}} />),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

it("says why a route is still there when removing it was refused", async () => {
  state.command.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Saved computers could not be written."))),
  );
  const remove = container.querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!;
  await act(async () => remove.click());
  expect(state.command).toHaveBeenCalledExactlyOnceWith("remove", {
    environmentId,
    routeId: expect.any(String),
  });
  expect(state.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "error",
      title: "Could not remove the route",
      description: "Saved computers could not be written.",
    }),
  );
});

it("tells a screen reader which route moves, by name and place", async () => {
  const grip = container.querySelector<HTMLButtonElement>('button[aria-label^="Reorder"]')!;
  const press = async (target: EventTarget, code: string) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code }));
      // The library listens for the next key one turn of the event loop later.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const spoken = () =>
    [...document.querySelectorAll('[role="status"]')].map((region) => region.textContent).join("");

  // An ordered list may hold only its rows, so the spoken text is not among them.
  expect(container.querySelector('[role="status"]')).toBeNull();
  grip.focus();
  await press(grip, "Space");
  expect(spoken()).toMatch(/^Holding .+, place 1 of 2\.$/);
  expect(spoken()).not.toContain("home");
  await press(document, "Escape");
  expect(spoken()).toMatch(/ is back at place 1 of 2\.$/);
});
