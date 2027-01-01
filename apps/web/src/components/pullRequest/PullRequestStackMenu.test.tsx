// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectId,
  PullRequestOperationError,
  type PullRequestStack,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { runAction, updateToast } = vi.hoisted(() => ({ runAction: vi.fn(), updateToast: vi.fn() }));

vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => runAction }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("../ui/toast", () => ({ toastManager: { add: () => "toast", update: updateToast } }));

import { PullRequestStackMenu } from "./PullRequestStackMenu";

const layer = (number: number) => ({
  number,
  title: `Part ${number}`,
  headSha: `sha${number}`,
  headBranch: `part-${number}`,
  state: "open" as const,
});
const stack: PullRequestStack = {
  id: "stack",
  number: 7,
  url: "https://github.com/acme/shop/stacks/7",
  base: "main",
  layers: [layer(1), layer(2), layer(3)],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const show = (number: number, current = stack) =>
  act(() =>
    root.render(
      <PullRequestStackMenu
        hostLabel="GitHub"
        stack={current}
        reference={{ projectId: ProjectId.make("shop"), repository: "acme/shop", number }}
        environmentId={EnvironmentId.make("mac")}
        canMerge
        canRebase
        mergeMethod="squash"
        onActed={() => undefined}
      />,
    ),
  );
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  runAction.mockReset();
  updateToast.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await show(2);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = (within: ParentNode) =>
  [...within.querySelectorAll("button")].find((node) => node.textContent === "Merge stack")!;

it("requires fresh confirmation when a lower layer changes before the merge", async () => {
  runAction.mockResolvedValue(AsyncResult.success(undefined));
  await act(() => button(container).click());
  const confirm = button(document.querySelector("[role=dialog]")!);
  const pushed = { ...layer(1), headSha: "replacement" };
  await show(2, { ...stack, layers: [pushed, layer(2), layer(3)] });
  await act(async () => confirm.click());
  expect(runAction).not.toHaveBeenCalled();

  await act(() => button(container).click());
  // A refresh of an unrelated layer leaves this confirmation alone.
  await show(2, { ...stack, layers: [pushed, layer(2), { ...layer(3), headSha: "later" }] });
  await act(async () => button(document.querySelector("[role=dialog]")!).click());
  expect(runAction.mock.lastCall?.[0].input.expectedStackHeads).toEqual([
    { number: 1, headSha: "replacement" },
    { number: 2, headSha: "sha2" },
  ]);
});

it("tells why the host refused in the host's words alone", async () => {
  runAction.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(
        new PullRequestOperationError({
          operation: "runAction",
          detail: "Part 1 needs an approving review.",
        }),
      ),
    ),
  );
  await act(() => button(container).click());
  await act(async () => button(document.querySelector("[role=dialog]")!).click());

  expect(updateToast).toHaveBeenCalledWith("toast", {
    type: "error",
    title: "Could not merge the stack",
    description: "Part 1 needs an approving review.",
    data: { whenNamesHidden: { description: "Error details hidden." } },
  });
});

it("keeps asking about the merge while the dialog fades out", async () => {
  // A fade that is still running, which is what keeps a closing dialog on screen.
  Element.prototype.getAnimations = () => [
    { finished: new Promise<Animation>(() => undefined) } as Animation,
  ];
  runAction.mockReturnValue(new Promise(() => undefined));
  await act(() => button(container).click());
  const dialog = document.querySelector("[role=dialog]")!;
  expect(dialog.textContent).toContain("Merge 2 pull requests?");
  await act(async () => button(dialog).click());

  expect(dialog.isConnected).toBe(true);
  expect(dialog.textContent).toContain("Merge 2 pull requests?");
  Reflect.deleteProperty(Element.prototype, "getAnimations");
});

it("asks about one pull request when only the lowest layer is merged", async () => {
  await show(1);
  await act(() => button(container).click());
  expect(document.querySelector("[role=dialog] h2")!.textContent).toBe("Merge 1 pull request?");
});
