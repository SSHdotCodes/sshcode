// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts";
import { act, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ workflows: [] as unknown[], navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("./useWorkflows", () => ({
  useWorkflowCommands: () => ({}),
  useWorkflowsState: () => ({ state: { workflows: state.workflows }, loading: false }),
}));
vi.mock("./workflowModels", () => ({ useWorkflowModelCatalog: () => ({ describe: () => null }) }));

import {
  ComposerWorkflowPicker,
  openComposerWorkflowPicker,
  setComposerWorkflow,
  useComposerWorkflow,
} from "./ComposerWorkflow";
import { exampleWorkflow } from "./workflowExamples";

const ignorePick = () => {};

/** A message box with its list outside of it, as the app draws them, beside another chat's box. */
function Boxes({ onPicked = ignorePick }: { onPicked?: () => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const { pending, pickerOpen } = useComposerWorkflow("left");
  return (
    <>
      <form data-chat-composer-form="true">
        <textarea aria-label="left" ref={setAnchor} />
        {pending ? <output>{pending.name}</output> : null}
      </form>
      {pickerOpen
        ? createPortal(
            <ComposerWorkflowPicker
              environmentId={EnvironmentId.make("mac")}
              targetKey="left"
              anchor={anchor}
              onPicked={onPicked}
            />,
            document.body,
          )
        : null}
      <form data-chat-composer-form="true">
        <textarea aria-label="right" />
      </form>
    </>
  );
}

let root: Root;
let container: HTMLDivElement;
const box = (name: string) => container.querySelector(`[aria-label="${name}"]`)!;
const list = () => document.querySelector('[role="listbox"]');
/** Whether the key still does what it does without the list. */
const press = (target: Element, key: string) => {
  let kept = true;
  act(() => {
    kept = target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
  return kept;
};

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.workflows = [{ ...exampleWorkflow("2026-11-06T17:00:00.000Z", false), name: "Opus team" }];
  state.navigate.mockReset();
  setComposerWorkflow("left", null as never);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  openComposerWorkflowPicker("left");
  act(() => root.render(<Boxes />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("leaves the keys typed in another chat's message box to that box", () => {
  for (const key of ["ArrowDown", "Escape", "Enter"]) expect(press(box("right"), key)).toBe(true);
  expect(list()).not.toBeNull();
  expect(container.querySelector("output")).toBeNull();

  expect(press(box("left"), "Enter")).toBe(false);
  expect(container.querySelector("output")!.textContent).toBe("Opus team");
  expect(list()).toBeNull();
});

it("lets Enter press the button that is focused in the list", () => {
  state.workflows = [];
  act(() => root.render(<Boxes key="empty" />));
  const draw = list()!.querySelector("button")!;
  expect(draw.textContent).toBe("Draw one");
  expect(press(draw, "Enter")).toBe(true);
  expect(press(draw, "Escape")).toBe(false);
  expect(list()).toBeNull();
});

it.each(["moved", "removed"])(
  "keeps Enter on the workflow the pointer selected when it is %s",
  (change) => {
    const other = { ...exampleWorkflow("2026-11-07T17:00:00.000Z", false), name: "Other team" };
    act(() => {
      list()!.children[0]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    state.workflows = change === "moved" ? [other, ...state.workflows] : [other];
    act(() => root.render(<Boxes onPicked={vi.fn()} />));
    expect(list()?.textContent).toContain("Other team");
    press(box("left"), "Enter");
    if (change === "moved") {
      expect(container.querySelector("output")?.textContent).toBe("Opus team");
    } else {
      expect(container.querySelector("output")).toBeNull();
      expect(list()).not.toBeNull();
      act(() => list()!.querySelector("button")!.click());
      expect(container.querySelector("output")?.textContent).toBe("Other team");
    }
  },
);

it("shows the workflow the arrow keys chose, also under a resting pointer", () => {
  state.workflows = Array.from({ length: 20 }, (_, index) => ({
    ...exampleWorkflow("2026-11-06T17:00:00.000Z", false),
    id: `workflow-${index}`,
    name: `Team ${index}`,
  }));
  const shown: Array<string | null> = [];
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    shown.push(this.querySelector("span")!.textContent);
  };
  act(() => root.render(<Boxes key="many" />));
  for (let step = 0; step < 12; step += 1) press(box("left"), "ArrowDown");
  expect(shown.at(-1)).toBe("Team 12");

  // The browser reports a row that scrolled under the pointer as entered, not as moved over.
  const mouse = (type: string) =>
    act(() => {
      list()!.children[9]!.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    });
  const chosen = () => list()!.querySelector('[aria-selected="true"] span')!.textContent;
  mouse("mouseover");
  expect(chosen()).toBe("Team 12");
  mouse("mousemove");
  expect(chosen()).toBe("Team 9");
});

it("shows an alias in the picker and attaches the real workflow", async () => {
  expect(list()!.textContent).toContain("Opus team");
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(list()!.textContent).not.toContain("Opus team");
  expect(list()!.textContent).toMatch(/Task \w+/);
  expect(press(box("left"), "Enter")).toBe(false);
  expect(container.querySelector("output")!.textContent).toBe("Opus team");
});
