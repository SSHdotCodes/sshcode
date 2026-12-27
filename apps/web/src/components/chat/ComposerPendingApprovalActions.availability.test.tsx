// @vitest-environment jsdom
import { RuntimeRequestId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";

let root: Root;
let container: HTMLDivElement;
const respond = vi.fn(async () => undefined);
async function render(canRespond: boolean, id = "approval") {
  await act(async () =>
    root.render(
      <ComposerPendingApprovalActions
        requestId={RuntimeRequestId.make(id)}
        canRespond={canRespond}
        isResponding={false}
        onRespondToApproval={respond}
      />,
    ),
  );
}
function more() {
  return container.querySelector<HTMLButtonElement>('[aria-label="More approval options"]')!;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  respond.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("does not offer secondary decisions when the provider cannot receive them", async () => {
  await render(false);
  await act(async () => more().click());
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(respond).not.toHaveBeenCalled();
});

it("stops secondary decisions in an already open menu when the provider goes away", async () => {
  await render(true);
  await act(async () => more().click());
  const allow = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (item) => item.textContent === "Allow until the agent restarts",
  )!;
  expect(allow).toBeDefined();
  await render(false);
  await act(async () => allow.click());
  expect(respond).not.toHaveBeenCalled();
});

it("does not approve the next request with the second click of a double click", async () => {
  const approve = (detail: number) =>
    act(async () => {
      container
        .querySelector('[data-approval-decision="accept"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  await render(true, "first");
  await approve(1);
  await render(true, "second");
  await approve(2);
  expect(respond.mock.calls).toEqual([["first", "accept"]]);
  await approve(1);
  expect(respond).toHaveBeenLastCalledWith("second", "accept");
});
