// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationsAtom: Atom.make(
        new Map([
          [
            "mac",
            {
              entry: { target: { _tag: "PrimaryConnectionTarget", label: "Orchard" } },
              connection: { phase: "connected" },
              serverConfig: {
                environment: { label: "Garden", capabilities: { usagePriceOverrides: true } },
              },
            },
          ],
        ]),
      ),
    },
  };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const settings = Atom.make({ usagePriceOverrides: {}, usageModelAliases: {} });
  return { serverEnvironment: { settingsValueAtom: () => settings, updateSettings: {} } };
});
vi.mock("../../state/session", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: ["settings:write"] }),
  );
  return {
    environmentSession: { sessionStateAtom: () => session },
    readEnvironmentScope: () => true,
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { UsagePriceOverrides } from "./UsagePriceOverrides";

let root: Root;
let container: HTMLDivElement;
const onOpenChange = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onOpenChange.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <UsagePriceOverrides
        usage={[]}
        initialSelectedEnvironmentIds={new Set([EnvironmentId.make("mac")])}
        initialModel="my-model"
        onOpenChange={onOpenChange}
      />,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const price = () =>
  document.querySelector<HTMLInputElement>('[aria-label="Input price for my-model"]')!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(price(), value);
    price().dispatchEvent(new Event("input", { bubbles: true }));
  });
const clickBeside = () =>
  act(async () => {
    const beside = document.querySelector('[data-slot="dialog-viewport"]')!;
    const at = { bubbles: true, cancelable: true, button: 0 };
    beside.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerType: "mouse" }));
    beside.dispatchEvent(new MouseEvent("mousedown", at));
    beside.dispatchEvent(new MouseEvent("mouseup", at));
    beside.dispatchEvent(new MouseEvent("click", at));
  });

it("names the selected computer by its current name before prices are saved", async () => {
  expect(document.querySelector("#usage-prices-selection")?.textContent).toBe("Garden");
});

it("keeps typed prices when the click goes beside the window", async () => {
  await type("1.25");
  await clickBeside();
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(price().value).toBe("1.25");

  await type("");
  await clickBeside();
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
