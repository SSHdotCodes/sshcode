// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectWriteFileError,
  type ProjectWriteFileInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

/** The project's folder. */
const added = vi.hoisted(() => vi.fn());
const interrupt = vi.hoisted(() => vi.fn(() => false));
const files = vi.hoisted(() => new Map<string, string>());

vi.mock("../ChatMarkdown", () => ({ default: () => null }));
vi.mock("../ui/menu", () => ({
  Menu: (props: { children: ReactNode }) => props.children,
  MenuTrigger: () => null,
  MenuPopup: (props: { children: ReactNode }) => props.children,
  MenuItem: (props: { children: ReactNode; onClick: () => void }) => (
    <button onClick={props.onClick}>{props.children}</button>
  ),
}));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: added, close: () => {} },
}));
vi.mock("~/state/projects", () => ({ projectEnvironment: { writeFile: {} } }));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand:
    () =>
    async ({ input }: { input: ProjectWriteFileInput }) => {
      if (input.createOnly && files.has(input.relativePath))
        return AsyncResult.failure(
          Cause.fail(new ProjectWriteFileError({ ...input, failure: "file_changed" })),
        );
      files.set(input.relativePath, input.contents);
      if (interrupt()) return AsyncResult.failure(Cause.interrupt());
      return AsyncResult.success({ relativePath: input.relativePath });
    },
}));

import { ProposedPlanCard } from "./ProposedPlanCard";

const press = async (name: string) => {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === name,
  );
  if (!button) throw new Error(`No button "${name}".`);
  await act(async () => button.click());
};

it("asks before a saved plan replaces a file in the project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const show = (planMarkdown: string) =>
    act(async () =>
      root.render(
        <ProposedPlanCard
          planMarkdown={planMarkdown}
          environmentId={EnvironmentId.make("computer")}
          cwd="/repo"
          workspaceRoot="/repo"
          entryId="plan"
          expandedEntries={new Set()}
          onToggle={() => {}}
        />,
      ),
    );
  await show("# Release\n\nFirst idea");
  await press("Save to workspace");
  await press("Save");
  const [name] = [...files.keys()];
  expect(files.size).toBe(1);
  files.set(name!, "# Release\n\nFirst idea, with my own notes");

  await show("# Release\n\nSecond idea");
  await press("Save to workspace");
  const path = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  const enter = (options: KeyboardEventInit = {}) =>
    act(async () => {
      path().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...options }),
      );
    });
  await press("Save");
  expect(files.get(name!)).toContain("my own notes");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("already a file");
  expect(document.activeElement).toBe(path());
  const replace = () =>
    [...document.querySelectorAll("button")].find((each) => each.textContent === "Replace")!;
  // A fast answer changes Save into Replace under the second click.
  await act(async () => {
    replace().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
  });
  expect(files.get(name!)).toContain("my own notes");
  await enter();
  expect(files.get(name!)).toContain("my own notes");

  expect(path().value).toBe(name);
  expect(path().placeholder).toBe(name);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("/repo");
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(path().readOnly).toBe(true);
  expect(path().value).toMatch(/^File \w+$/);
  expect(path().placeholder).not.toBe(name);
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("/repo");
  const setData = vi.fn();
  const copy = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(copy, "clipboardData", { value: { setData } });
  path().dispatchEvent(copy);
  expect(setData).toHaveBeenCalledWith("text/plain", name);
  // Nobody can agree to replace a file they cannot see.
  expect(replace().disabled).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "Turn off screen recording privacy",
  );
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
  );
  expect(replace().disabled).toBe(false);
  await press("Replace");
  expect(files.get(name!)).toContain("Second idea");
  expect(files.size).toBe(1);
  expect(added).toHaveBeenLastCalledWith(
    expect.objectContaining({
      description: name,
      data: { whenNamesHidden: { description: expect.stringMatching(/^File \w+$/) } },
    }),
  );
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
  );
  await show("# Release\n\nThird idea");
  await press("Save to workspace");
  await enter({ isComposing: true });
  await enter({ keyCode: 229 });
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await enter();
  expect(files.get(name!)).toContain("Second idea");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("already a file");
  interrupt.mockReturnValueOnce(true);
  added.mockClear();
  await press("Replace");
  expect(files.get(name!)).toContain("Third idea");
  expect(added.mock.calls.map(([notice]) => notice)).toMatchObject([
    { type: "warning", description: expect.stringMatching(/check the file/i) },
  ]);
  // The first write may have arrived. A retry needs fresh permission to overwrite later edits.
  files.set(name!, "New notes");
  expect(path().value).toBe(name);
  await press("Save");
  expect(files.get(name!)).toBe("New notes");
  expect(replace()).toBeDefined();
  await act(async () => root.unmount());
});
