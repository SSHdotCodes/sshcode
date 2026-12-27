// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ run: vi.fn(), pickFolder: vi.fn() }));
vi.mock("../../env", () => ({ isElectron: true }));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { pickFolder: h.pickFolder } }),
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "mac" }));
vi.mock("../../state/server", () => ({ serverEnvironment: { sharedSkillsCommand: "skills" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.run }));
vi.mock("../../state/useSharedSkills", () => ({ useSharedSkillsCatalog: () => ({ skills: [] }) }));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { SharedSkillsSettings } from "./SharedSkillsSettings";

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  h.pickFolder.mockReset().mockResolvedValue("/Users/me/skills/review");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (id: string, label: string) =>
  act(async () =>
    root.render(
      <SharedSkillsSettings
        environmentId={EnvironmentId.make(id)}
        environmentLabel={label}
        showMachineNote
      />,
    ),
  );
const press = (text: string) =>
  act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === text)!.click(),
  );

it("picks a folder of this computer in the desktop app", async () => {
  await show("mac", "MacBook");
  await press("Add from a folder");
  expect(h.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: "mac",
    input: { type: "addFolder", path: "/Users/me/skills/review" },
  });
});

it.each([
  ["Skill folder path", "Add folder", "/skills/"],
  ["Git URL", "Add Git URL", "https://example.invalid/"],
])("keeps the next %s typed while an add is saving", async (label, action, prefix) => {
  let reply!: (result: unknown) => void;
  h.run.mockReturnValueOnce(
    new Promise((resolve) => {
      reply = resolve;
    }),
  );
  await show("other", "Computer");
  const field = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const enter = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  enter(prefix + "first");
  await press(action);
  enter(prefix + "next");
  await act(async () => reply(AsyncResult.success(undefined)));
  expect(field.value).toBe(prefix + "next");
  await press(action);
  expect(field.value).toBe("");
});

it("takes a typed path for another computer, whose folders the picker can't show", async () => {
  await show("tower", "Tower");
  expect(host.textContent).not.toContain("Add from a folder");
  const field = host.querySelector<HTMLInputElement>('[aria-label="Skill folder path"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "/home/me/skills/review",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Add folder");
  expect(h.pickFolder).not.toHaveBeenCalled();
  expect(h.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: "tower",
    input: { type: "addFolder", path: "/home/me/skills/review" },
  });
});
