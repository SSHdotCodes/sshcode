// @vitest-environment jsdom
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";

const environment = {
  environmentId: "computer",
  serverConfig: {
    keybindings: [] as ResolvedKeybindingsConfig,
    keybindingsConfigPath: null,
    availableEditors: [],
  },
};
vi.mock("@tanstack/react-router", () => ({
  useCanGoBack: () => false,
  useLocation: () => "",
  useNavigate: () => vi.fn(),
}));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ environment, connectedEnvironments: [environment] }),
  useOptionalSettingsScope: () => null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(["computer"]),
}));
const save = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => save }));
vi.mock("../../editorPreferences", () => ({ useOpenInPreferredEditor: () => vi.fn() }));

import { useEscapeToGoBack } from "../../hooks/useNavigateBack";
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

let root: Root;
beforeEach(() => {
  save.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  environment.serverConfig = { ...environment.serverConfig, keybindings: [] };
  vi.unstubAllGlobals();
});

it("takes the keyboard into the new keybinding, whose button turns off", () => {
  act(() => root.render(<KeybindingsSettingsPanel />));
  const add = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Add keybinding",
  )!;
  act(() => {
    add.focus();
    add.click();
  });
  expect(add.disabled).toBe(true);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Command");
});

const labelled = (label: string) =>
  document.querySelector<HTMLElement>(`[aria-label^="${label}"]`)!;

const COMMAND = "Queue: Send First Queued Message as Steer";

it("keeps the command's menu label after choosing it for a new shortcut", async () => {
  act(() => root.render(<KeybindingsSettingsPanel />));
  const add = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Add keybinding",
  )!;
  act(() => add.click());
  const trigger = labelled("Command");
  expect(trigger.textContent).toBe("Command");
  await act(async () => trigger.click());
  const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => item.textContent === "Notes: Open",
  )!;
  await act(async () => choice.click());
  expect(trigger.textContent).toBe("Notes: Open");
});

/** Starts changing that shortcut and presses Ctrl+Alt+Y in it. */
function recordShortcut() {
  act(() => labelled(`Edit shortcut for ${COMMAND}:`).click());
  const field = labelled(`Keybinding for ${COMMAND}`) as HTMLInputElement;
  act(() => {
    field.focus();
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "y", ctrlKey: true, altKey: true, bubbles: true }),
    );
  });
  expect(field.value).toContain("alt+y");
}

const saveButtons = () =>
  [...document.querySelectorAll("button")].filter((button) => button.textContent === "Save");

it("keeps each shortcut locked until its own save finishes", async () => {
  const first = deferred<{ _tag: "Success" }>();
  const second = deferred<{ _tag: "Success" }>();
  save
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue({ _tag: "Success" });
  act(() => root.render(<KeybindingsSettingsPanel />));
  recordShortcut();
  const one = saveButtons()[0]!;
  act(() => one.click());
  act(() => labelled("Edit shortcut for Notes: Open:").click());
  act(() => {
    labelled("Keybinding for Notes: Open").dispatchEvent(
      new KeyboardEvent("keydown", { key: "u", ctrlKey: true, altKey: true, bubbles: true }),
    );
  });
  const two = saveButtons()[0]!;
  act(() => two.click());
  expect.soft(one.disabled).toBe(true);
  await act(async () => first.resolve({ _tag: "Success" }));
  expect(one.disabled).toBe(false);
  await act(async () => two.click());
  expect(save).toHaveBeenCalledTimes(2);
  await act(async () => second.resolve({ _tag: "Success" }));
  expect(two.disabled).toBe(false);
});

it("keeps a shortcut being changed when another binding is saved", () => {
  act(() => root.render(<KeybindingsSettingsPanel />));
  recordShortcut();
  const other = DEFAULT_RESOLVED_KEYBINDINGS[0]!;
  // The server's answer to saving that one: it leaves the defaults and joins the custom ones.
  environment.serverConfig = { ...environment.serverConfig, keybindings: [other] };
  act(() => root.render(<KeybindingsSettingsPanel />));
  expect((labelled(`Keybinding for ${COMMAND}`) as HTMLInputElement | null)?.value).toContain(
    "alt+y",
  );
});

it("can save after a half-typed condition was closed", async () => {
  act(() => root.render(<KeybindingsSettingsPanel />));
  recordShortcut();
  expect(saveButtons()[0]!.disabled).toBe(false);
  await act(async () => labelled(`Edit when clause for ${COMMAND}`).click());
  const expression = labelled("When expression") as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      expression,
      "terminalFocus &&",
    );
    expression.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(saveButtons()[0]!.disabled).toBe(true);
  await act(async () => labelled(`Edit when clause for ${COMMAND}`).click());
  expect(document.querySelector('[aria-label="When expression"]')).toBeNull();
  expect(saveButtons()[0]!.disabled).toBe(false);
});

const leaveSettings = vi.fn();
function SettingsPage() {
  useEscapeToGoBack(leaveSettings);
  return <KeybindingsSettingsPanel />;
}
const pressEscape = () =>
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

it.each(["its Save button", "nothing"])(
  "Escape first drops a shortcut that is not saved, with the keyboard on %s",
  (place) => {
    leaveSettings.mockClear();
    act(() => root.render(<SettingsPage />));
    recordShortcut();
    act(() =>
      place === "nothing"
        ? labelled(`Keybinding for ${COMMAND}`).blur()
        : saveButtons()[0]!.focus(),
    );

    pressEscape();
    expect(leaveSettings).not.toHaveBeenCalled();
    expect(saveButtons()).toHaveLength(0);
    expect(labelled(`Edit shortcut for ${COMMAND}:`)).not.toBeNull();

    pressEscape();
    expect(leaveSettings).toHaveBeenCalledOnce();
  },
);

it("Escape closes a half-made new keybinding before it leaves Settings", () => {
  leaveSettings.mockClear();
  act(() => root.render(<SettingsPage />));
  const add = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Add keybinding",
  )!;
  act(() => add.click());
  const field = labelled("Keybinding for new keybinding");
  act(() => field.focus());
  act(() => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "y", ctrlKey: true, altKey: true, bubbles: true }),
    );
  });
  act(() => field.blur());

  pressEscape();
  expect(leaveSettings).not.toHaveBeenCalled();
  expect(labelled("Keybinding for new keybinding")).toBeNull();
  pressEscape();
  expect(leaveSettings).toHaveBeenCalledOnce();
});

it("keeps the keyboard on a condition's own button after it changed the condition", async () => {
  act(() => root.render(<KeybindingsSettingsPanel />));
  await act(async () => labelled(`Edit when clause for ${COMMAND}`).click());
  const expression = labelled("When expression") as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      expression,
      "terminalOpen && terminalFocus",
    );
    expression.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const negate = labelled("Negate terminalFocus");
  act(() => {
    negate.focus();
    negate.click();
  });
  expect(expression.value).toBe("terminalOpen && !terminalFocus");
  expect(labelled("Negate terminalFocus").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(labelled("Negate terminalFocus"));
});
