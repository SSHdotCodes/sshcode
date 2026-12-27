// @vitest-environment jsdom
import { EnvironmentId, type Bot } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const run = vi.hoisted(() => vi.fn());
vi.mock("./useBots", async (load) => ({
  ...(await load<typeof import("./useBots")>()),
  useBotCommand: () => run,
}));

import { BotMemoryRow } from "./BotChat";

let root: Root;
let host: HTMLUListElement;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  run.mockReset().mockResolvedValue({ ok: true });
  host = document.createElement("ul");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <BotMemoryRow
        environmentId={EnvironmentId.make("local")}
        bot={{ id: "bot", name: "Bot" } as Bot}
        entry={{ id: "note", at: "2026-12-25", text: "Old note" }}
        canEdit
      />,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("saving an untouched note after a remote edit shows the newer note", async () => {
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label^=Edit]")!.click());
  await act(async () =>
    root.render(
      <BotMemoryRow
        environmentId={EnvironmentId.make("local")}
        bot={{ id: "bot", name: "Bot" } as Bot}
        entry={{ id: "note", at: "2026-12-25", text: "Newer note" }}
        canEdit
      />,
    ),
  );
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click(),
  );
  expect(run).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Newer note");
});

it("saves or drops a note only on a key that is not part of composing a word", async () => {
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label^=Edit]")!.click());
  const box = () => host.querySelector("textarea");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      box(),
      "New note",
    );
    box()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const press = (key: string, isComposing: boolean) =>
    act(async () => {
      box()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, isComposing }));
    });
  await press("Enter", true);
  await press("Escape", true);
  expect(run).not.toHaveBeenCalled();
  expect(box()?.value).toBe("New note");

  await press("Enter", false);
  expect(run).toHaveBeenCalledOnce();
  expect(box()).toBeNull();
});
