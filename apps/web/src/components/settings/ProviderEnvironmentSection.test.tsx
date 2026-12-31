// @vitest-environment jsdom
import { SharedKeyId, type ProviderInstanceEnvironmentVariable } from "@t3tools/contracts";
import { receiveWindowMessage } from "../../chatWindow/windowMessages";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));

import { ProviderEnvironmentSection } from "./ProviderInstanceCard";

let root: Root;
let host: HTMLElement;
const save = vi.fn<(environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void>();
const unsaved = vi.fn<(unsaved: boolean) => void>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  save.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const serverHas = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) =>
  act(() =>
    root.render(
      <ProviderEnvironmentSection
        environment={environment}
        onChange={save}
        onUnsavedChange={unsaved}
      />,
    ),
  );
const field = (label: string) =>
  host.querySelector<HTMLInputElement>(`input[aria-label="Environment variable ${label}"]`)!;
const add = () =>
  act(() =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent.includes("Add variable"))!
      .click(),
  );
async function type(label: string, text: string, leave = true) {
  const input = field(label);
  await act(() => input.focus());
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  if (leave) await act(() => input.blur());
}

it("keeps the variable being typed when the answer to the one before arrives", async () => {
  await serverHas([]);
  await add();
  await type("name 1", "FIRST_KEY");
  await type("value 1", "one");
  expect(save).toHaveBeenLastCalledWith([
    { name: "FIRST_KEY", value: "one", sensitive: true, valueRedacted: false },
  ]);
  await add();
  await type("name 2", "SECOND_K", false);

  const first = { name: "FIRST_KEY", value: "", sensitive: true, valueRedacted: true };
  await serverHas([first]);
  expect(document.activeElement).toBe(field("name 2"));
  expect(field("name 2").value).toBe("SECOND_K");
  await act(() => field("name 2").blur());
  expect(save).toHaveBeenLastCalledWith([first, { name: "SECOND_K", value: "", sensitive: true }]);
});

it("follows a change made elsewhere", async () => {
  const variable = (name: string) => ({ name, value: name, sensitive: false });
  await serverHas([variable("A"), variable("B")]);
  await serverHas([variable("B"), variable("C")]);
  expect([field("name 1").value, field("name 2").value]).toEqual(["B", "C"]);
  expect(field("name 3")).toBeNull();
});

it("says that a variable with an unusable name is not saved", async () => {
  await serverHas([]);
  await add();
  expect(host.querySelector("[role=alert]")).toBeNull();
  await type("name 1", "MY KEY");
  expect(save).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Not saved yet");
  expect(unsaved).toHaveBeenLastCalledWith(true);
  await type("name 1", "MY_KEY");
  expect(unsaved).toHaveBeenLastCalledWith(false);
  expect(save).toHaveBeenCalledOnce();
  expect(host.querySelector("[role=alert]")).toBeNull();
});

const stored = { name: "API_KEY", value: "", sensitive: true, valueRedacted: true };
const lock = () =>
  act(() => host.querySelector<HTMLElement>('[aria-label$="as sensitive"]')!.click());

it("keeps a saved value when its lock is pressed", async () => {
  await serverHas([stored]);
  await lock();
  // The server never sends the value back, so saving now would erase it.
  expect(save).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("type it again");
  await lock();
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(save).toHaveBeenLastCalledWith([stored]);

  await lock();
  await type("value 1", "https://example.com");
  expect(save).toHaveBeenLastCalledWith([
    { name: "API_KEY", value: "https://example.com", sensitive: false, valueRedacted: false },
  ]);
});

it("keeps a saved value until it is typed again under its new name", async () => {
  await serverHas([stored]);
  await type("name 1", "NEW_KEY");
  expect(save).not.toHaveBeenCalled();
  expect(field("value 1").placeholder).not.toContain("Stored secret");

  // A change from elsewhere does not throw the new name away.
  const other = { name: "OTHER", value: "1", sensitive: false };
  await serverHas([stored, other]);
  expect(field("name 1").value).toBe("NEW_KEY");
  expect(field("name 2").value).toBe("OTHER");

  await type("value 1", "sk-1");
  expect(save).toHaveBeenLastCalledWith([
    { name: "NEW_KEY", value: "sk-1", sensitive: true, valueRedacted: false },
    other,
  ]);
});

it("asks before a saved value is erased, and only then", async () => {
  const plain = { name: "PLAIN", value: "1", sensitive: false };
  const remove = (name: string) =>
    act(async () =>
      host
        .querySelector<HTMLElement>(`[aria-label="Remove environment variable ${name}"]`)!
        .click(),
    );
  await serverHas([stored, plain]);
  confirm.mockResolvedValueOnce(false);
  await remove("API_KEY");
  expect(confirm.mock.lastCall?.[0]).toContain("Remove API_KEY?");
  expect(save).not.toHaveBeenCalled();

  confirm.mockResolvedValueOnce(true);
  await remove("API_KEY");
  expect(save).toHaveBeenLastCalledWith([plain]);

  await remove("PLAIN");
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith([]);
});

it("keeps what was saved elsewhere while it asked whether to remove a value", async () => {
  const saved = (name: string) => ({ name, value: "", sensitive: true, valueRedacted: true });
  await serverHas([saved("OLD_KEY")]);
  let answer!: (remove: boolean) => void;
  confirm.mockReset().mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await act(() =>
    host
      .querySelector<HTMLButtonElement>('button[aria-label="Remove environment variable OLD_KEY"]')!
      .click(),
  );
  // Another window saves; its provider is what this save has to start from.
  const saveNow = vi.fn();
  await act(() =>
    root.render(
      <ProviderEnvironmentSection
        environment={[saved("OLD_KEY"), saved("FROM_ELSEWHERE")]}
        onChange={saveNow}
      />,
    ),
  );
  await act(async () => answer(true));
  expect(save).not.toHaveBeenCalled();
  expect(saveNow).toHaveBeenCalledExactlyOnceWith([saved("FROM_ELSEWHERE")]);
});

it("does not save a second variable under a name that is taken, which would erase its key", async () => {
  await serverHas([stored]);
  await add();
  await type("name 2", "API_KEY");
  // Saving both would write the empty second one over the saved key.
  expect(save).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("API_KEY is already in use");
  await type("name 2", "OTHER_KEY");
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(save).toHaveBeenLastCalledWith([
    stored,
    { name: "OTHER_KEY", value: "", sensitive: true },
  ]);
});

it("keeps a new variable that could not be saved yet when something changes elsewhere", async () => {
  await serverHas([stored]);
  await add();
  // The value first, the name still missing; then a name that cannot be used, then a taken one.
  await type("value 2", "sk-2");
  const other = { name: "OTHER", value: "1", sensitive: false };
  await serverHas([stored, other]);
  expect(field("value 3").value).toBe("sk-2");
  await type("name 3", "MY KEY");
  await serverHas([stored]);
  expect(field("name 2").value).toBe("MY KEY");
  await type("name 2", "API_KEY");
  await serverHas([stored, other]);
  expect(field("name 3").value).toBe("API_KEY");
  expect(save).not.toHaveBeenCalled();

  await type("name 3", "MY_KEY");
  expect(save).toHaveBeenLastCalledWith([
    stored,
    other,
    { name: "MY_KEY", value: "sk-2", sensitive: true, valueRedacted: false },
  ]);
});

it("asks before a shared key takes the place of a saved value", async () => {
  const sharedKeys = { work: { label: "Work", value: "", valueRedacted: true } } as never;
  const plain = { name: "PLAIN", value: "1", sensitive: false };
  await act(() =>
    root.render(
      <ProviderEnvironmentSection
        environment={[stored, plain]}
        onChange={save}
        sharedKeys={sharedKeys}
      />,
    ),
  );
  const pickShared = async (name: string) => {
    await act(async () =>
      host.querySelector<HTMLElement>(`[aria-label="Use a shared key for ${name}"]`)!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
        .find((item) => item.textContent === "Work")!
        .click(),
    );
  };
  confirm.mockReset().mockResolvedValueOnce(false);
  await pickShared("API_KEY");
  expect(confirm.mock.lastCall?.[0]).toContain("Use a shared key for API_KEY?");
  expect(save).not.toHaveBeenCalled();

  confirm.mockResolvedValueOnce(true);
  await pickShared("API_KEY");
  expect(save).toHaveBeenLastCalledWith([
    { name: "API_KEY", value: "", sensitive: true, sharedKey: "work" },
    plain,
  ]);

  // Nothing is lost here that is not on the page.
  await pickShared("PLAIN");
  expect(confirm).toHaveBeenCalledTimes(2);
});

it("hides custom variable names, address and shared key across the controls without changing a save", async () => {
  const id = SharedKeyId.make("sample");
  const environment = [
    { name: "ZUQ_BASE", value: "https://zuqhost.invalid", sensitive: false },
    { name: "OPENAI_API_KEY", value: "", sensitive: true, sharedKey: id },
  ];
  await act(async () =>
    root.render(
      <ProviderEnvironmentSection
        environment={environment}
        sharedKeys={{ [id]: { label: "Zuqshared", value: "" } }}
        onChange={save}
      />,
    ),
  );
  expect(host.innerHTML).toContain("Zuqshared");
  expect(field("name 1").value).toBe("ZUQ_BASE");
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
  expect(host.innerHTML).not.toMatch(/zuq/i);
  expect(field("name 1").readOnly).toBe(true);
  expect(field("value 1").readOnly).toBe(true);
  expect(field("name 2").value).toBe("OPENAI_API_KEY");
  await add();
  await type("name 3", "OPENROUTER_API_KEY");
  expect(save.mock.lastCall?.[0].slice(0, 2)).toEqual(environment);
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
  );
  expect(field("value 1").value).toBe("https://zuqhost.invalid");
});
