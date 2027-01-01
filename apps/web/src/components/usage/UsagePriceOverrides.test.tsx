// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Cause from "effect/Cause";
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
const settings = Atom.make({ usagePriceOverrides: {}, usageModelAliases: {} });
vi.mock("../../state/server", () => ({
  serverEnvironment: { settingsValueAtom: () => settings, updateSettings: {} },
}));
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
const write = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => write }));

import { UsagePriceOverrides } from "./UsagePriceOverrides";

let root: Root;
let registry: AtomRegistry.AtomRegistry;
let container: HTMLDivElement;
const onOpenChange = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onOpenChange.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  registry = AtomRegistry.make();
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <UsagePriceOverrides
          usage={[]}
          initialSelectedEnvironmentIds={new Set([EnvironmentId.make("mac")])}
          initialModel="my-model"
          onOpenChange={onOpenChange}
        />
      </RegistryContext>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  registry.dispose();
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

it("lets a user reset another price without filling the suggested row", async () => {
  const stored = { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 };
  await act(async () => {
    registry.set(settings, { usagePriceOverrides: { sample: stored }, usageModelAliases: {} });
  });
  write.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await act(async () =>
    document
      .querySelector<HTMLElement>('[aria-label="Reset price for sample to automatic"]')!
      .click(),
  );
  await act(async () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Save changes")!.click(),
  );
  expect(write).toHaveBeenCalledWith({
    environmentId: "mac",
    input: { patch: { usagePriceOverrides: { sample: null } } },
  });
});

it("replaces the suggested row when another window supplies the price", async () => {
  await act(async () => {
    registry.set(settings, {
      usagePriceOverrides: {
        "my-model": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 5 },
      },
      usageModelAliases: {},
    });
  });
  expect(document.querySelectorAll('[aria-label="Input price for my-model"]')).toHaveLength(1);
  expect(price().value).toBe("3");
});

it.each(["edit", "reset"])(
  "does not deny a saved price %s after the answer is lost",
  async (action) => {
    const stored = { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 };
    await act(async () =>
      document.querySelector<HTMLElement>('[aria-label="Remove new model"]')!.click(),
    );
    await act(async () => {
      registry.set(settings, { usagePriceOverrides: { sample: stored }, usageModelAliases: {} });
    });
    const field = () =>
      document.querySelector<HTMLInputElement>('[aria-label="Input price for sample"]');
    const button = (name: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;
    write.mockReset().mockImplementation(async () => {
      registry.set(settings, {
        usagePriceOverrides:
          action === "edit" ? { sample: { ...stored, inputCostPerMillionTokens: 9 } } : {},
        usageModelAliases: {},
      });
      return AsyncResult.failure(Cause.interrupt());
    });
    await act(async () => {
      if (action === "reset")
        document
          .querySelector<HTMLElement>('[aria-label="Reset price for sample to automatic"]')!
          .click();
      else {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field(),
          "9",
        );
        field()!.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => button("Save changes").click());
    expect(write).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Save not confirmed");
    expect(document.body.textContent).not.toContain("Not saved");
    await act(async () => button("Try again").click());
    expect(write).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("Save not confirmed");
    expect(field()?.value).toBe(action === "edit" ? "9" : undefined);
  },
);

it("keeps an edited price and shows the missing rate after a reset in another window", async () => {
  const saved = { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 };
  await act(async () => {
    registry.set(settings, { usagePriceOverrides: { sample: saved }, usageModelAliases: {} });
  });
  const field = () =>
    document.querySelector<HTMLInputElement>('[aria-label="Input price for sample"]')!;
  await act(async () => {
    field().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "9");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    registry.set(settings, { usagePriceOverrides: {}, usageModelAliases: {} });
  });
  expect(field()?.value).toBe("9");
  expect(document.activeElement).toBe(field());
  expect(document.body.textContent).toContain("Output is required");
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
