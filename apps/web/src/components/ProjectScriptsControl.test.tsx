// @vitest-environment jsdom
import { EnvironmentId, type ProjectScript } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => noConfig },
}));
vi.mock("~/state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./projectScriptEditor", () => ({
  EMPTY_PROJECT_SCRIPT_INPUT: {},
  ProjectScriptEditorDialog: () => null,
  ScriptIcon: () => null,
}));

import ProjectScriptsControl from "./ProjectScriptsControl";

const noConfig = Atom.make(null);
const deploy: ProjectScript = {
  id: "deploy",
  name: "Deploy",
  command: "npm run deploy",
  icon: "play",
  runOnWorktreeCreate: false,
};
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("runs a script once on a double click, and again on a later click", async () => {
  const onRunScript = vi.fn();
  const result = async () => ({ _tag: "Success" }) as never;
  await act(async () =>
    root.render(
      <ProjectScriptsControl
        environmentId={EnvironmentId.make("mac")}
        displayMode="panel"
        scripts={[deploy]}
        onRunScript={onRunScript}
        onAddScript={result}
        onUpdateScript={result}
        onDeleteScript={result}
      />,
    ),
  );
  const run = container.querySelector('[aria-label="Run Deploy"]')!;
  const click = (detail: number) =>
    act(async () => run.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })));
  await click(1);
  await click(2);
  expect(onRunScript).toHaveBeenCalledTimes(1);
  // A slow second click counts as a first one again, and so does the keyboard, with 0.
  await click(1);
  await click(0);
  expect(onRunScript).toHaveBeenCalledTimes(3);
});
