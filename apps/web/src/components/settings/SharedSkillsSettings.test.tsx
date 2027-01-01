// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  run: vi.fn(),
  save: vi.fn(),
  pickFolder: vi.fn(),
  settings: null as unknown,
  allowed: true,
  library: [] as object[],
  found: [] as object[],
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) => (atom === "settings" ? h.settings : h.allowed),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => ({ data: query ? { skills: h.found } : null }),
}));
vi.mock("../ui/select", () => ({
  Select: (props: {
    value: string;
    disabled: boolean;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <div data-value={props.value}>
      {["on", "asked", "off"].map((use) => (
        <button
          key={use}
          aria-label={use}
          data-choose={use}
          disabled={props.disabled}
          onClick={() => props.onValueChange(use)}
        />
      ))}
      {props.children}
    </div>
  ),
  SelectItem: ({ children }: { children: ReactNode }) => <i>{children}</i>,
  SelectPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: "button",
  SelectValue: "b",
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: async () => true }));
vi.mock("../../env", () => ({ isElectron: true }));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { pickFolder: h.pickFolder } }),
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "mac" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    sharedSkillsCommand: "skills",
    updateSettings: { permissionAtom: () => "permission" },
    settingsValueAtom: () => "settings",
    toolsList: () => "tools",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "skills" ? h.run : h.save),
}));
vi.mock("../../state/useSharedSkills", () => ({
  useSharedSkillsCatalog: () => ({ skills: h.library }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: (row: Record<"title" | "status" | "control" | "children", ReactNode>) => (
    <div data-row={row.title}>
      <h3>{row.title}</h3>
      <small>{row.status}</small>
      {row.control}
      {row.children}
    </div>
  ),
}));

import { SharedSkillsSettings } from "./SharedSkillsSettings";

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.settings = { disabledSkills: [] };
  h.allowed = true;
  h.library = [];
  h.found = [];
  h.save.mockReset().mockResolvedValue({ _tag: "Success" });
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

it.each([
  ["Skill folder path", "Add folder", "/skills/review"],
  ["Git URL", "Add Git URL", "https://example.invalid/review"],
])("keeps the %s until installation is confirmed", async (label, action, value) => {
  h.run.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await show("other", "Computer");
  const field = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(action);
  expect(field.value).toBe(value);
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Check the skill list");
  await press(action);
  expect(field.value).toBe("");
  expect(host.querySelector("[role=alert]")).toBeNull();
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

const showList = () =>
  act(async () =>
    root.render(
      <SharedSkillsSettings
        environmentId={EnvironmentId.make("mac")}
        environmentLabel="MacBook"
        showMachineNote={false}
        defaults
      />,
    ),
  );
const choose = (name: string, use: string) =>
  act(async () =>
    host.querySelector<HTMLElement>(`[data-row="${name}"] [data-choose="${use}"]`)!.click(),
  );
const inLibrary = (name: string, enabled = true) => ({
  name,
  directoryName: name.toLowerCase(),
  enabled,
  source: "elsewhere",
  origin: "Managed elsewhere",
  harnesses: "Claude and Codex",
});

it("switching one skill leaves another window's skill choice alone", async () => {
  h.found = [{ name: "Indigo", providers: [] }];
  await showList();
  await choose("Indigo", "asked");
  const latest = { ...DEFAULT_SERVER_SETTINGS, disabledSkills: ["Violet"] };
  const saved = applyServerSettingsPatch(latest, h.save.mock.lastCall?.[0].input.patch);
  expect(saved.disabledSkills).toEqual(["Violet", "Indigo"]);
});

it("lists a skill once, with one choice for the library and the defaults together", async () => {
  h.library = [inLibrary("Indigo"), inLibrary("Violet"), inLibrary("Umber", false)];
  h.found = [
    { name: "indigo", providers: ["claude"] },
    { name: "Own", providers: ["claude"] },
  ];
  h.settings = { disabledSkills: ["violet", "Umber"] };
  await showList();
  const uses = [...host.querySelectorAll("[data-value]")].map((select) => [
    select.closest("[data-row]")!.getAttribute("data-row"),
    select.getAttribute("data-value"),
  ]);
  // Umber is off for everybody first; that chats would also start without it comes second.
  expect(uses).toEqual([
    ["Indigo", "on"],
    ["Own", "on"],
    ["Umber", "off"],
    ["Violet", "asked"],
  ]);

  await choose("Umber", "on");
  expect(h.save.mock.lastCall?.[0].input.patch).toEqual({
    disabledSkillName: "Umber",
    disabledSkills: ["violet"],
  });
  expect(h.run).toHaveBeenLastCalledWith({
    environmentId: "mac",
    input: { type: "setSharing", name: "Umber", enabled: true },
  });

  h.save.mockClear();
  await choose("Indigo", "off");
  expect(h.save).not.toHaveBeenCalled();
  expect(h.run).toHaveBeenLastCalledWith({
    environmentId: "mac",
    input: { type: "setSharing", name: "Indigo", enabled: false },
  });
});

it("keeps a skill off when its default could not be saved first", async () => {
  h.library = [inLibrary("Umber", false)];
  h.save.mockResolvedValue({ _tag: "Failure" });
  await showList();
  await choose("Umber", "asked");
  expect(h.save).toHaveBeenCalledOnce();
  expect(h.run).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("could not save");
});

it("folds a long list, and search looks through all of it", async () => {
  h.library = Array.from({ length: 40 }, (_, index) => inLibrary(`skill-${100 + index}`));
  await showList();
  expect(host.querySelectorAll("[data-value]")).toHaveLength(10);
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "139");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelector("[data-value]")?.closest("[data-row]")?.getAttribute("data-row")).toBe(
    "skill-139",
  );
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Show all 40 skills");
  expect(host.querySelectorAll("[data-value]")).toHaveLength(40);
});

it("does not bring a removed skill back as an agent's own until its agents were read again", async () => {
  h.library = [{ ...inLibrary("Indigo"), canRemove: true }];
  // What the agents reported before the removal, and still do for a while after it.
  h.found = [{ name: "indigo", providers: ["claude"] }];
  h.run.mockImplementation(async () => {
    h.library = [];
    return AsyncResult.success(undefined);
  });
  await showList();
  await press("Remove");
  expect(h.run.mock.lastCall?.[0].input.type).toBe("remove");
  await showList();
  expect(host.querySelector("[data-value]")).toBeNull();
});

it("offers no choice to somebody who may not change this computer's settings", async () => {
  h.library = [inLibrary("Indigo")];
  h.allowed = false;
  await showList();
  await choose("Indigo", "off");
  expect(h.run).not.toHaveBeenCalled();
});

it("clears the failed default warning when a different choice succeeds", async () => {
  h.library = [inLibrary("Indigo", false)];
  h.save.mockResolvedValueOnce({ _tag: "Failure" });
  await showList();
  await choose("Indigo", "asked");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("could not save");
  await choose("Indigo", "on");
  expect(h.run).toHaveBeenCalledOnce();
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("keeps sharing off when only the default was saved and retries the library change", async () => {
  h.library = [inLibrary("Indigo", false)];
  h.save.mockImplementationOnce(async () => {
    h.settings = { disabledSkills: ["Indigo"] };
    return { _tag: "Success" };
  });
  h.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Disk full"))));
  await showList();
  await choose("Indigo", "asked");
  await showList();
  expect(host.querySelector("[data-value]")?.getAttribute("data-value")).toBe("off");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Disk full");
  h.run.mockImplementationOnce(async () => {
    h.library = [inLibrary("Indigo")];
    return AsyncResult.success(undefined);
  });
  await choose("Indigo", "asked");
  await showList();
  expect(h.save).toHaveBeenCalledOnce();
  expect(host.querySelector("[data-value]")?.getAttribute("data-value")).toBe("asked");
  expect(host.querySelector("[role=alert]")).toBeNull();
});
