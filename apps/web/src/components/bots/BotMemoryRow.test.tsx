// @vitest-environment jsdom
import { EnvironmentId, type Bot } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";

const run = vi.hoisted(() => vi.fn());
vi.mock("./useBots", async (load) => ({
  ...(await load<typeof import("./useBots")>()),
  useBotCommand: () => run,
}));

import { forgetKeptState } from "../../hooks/useKeptState";
import { BotMemoryRow, BotMemorySection } from "./BotChat";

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
  vi.useRealTimers();
  forgetKeptState(() => true);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("adds the year to a note left open past midnight", async () => {
  await act(() => root.render(null));
  vi.useFakeTimers({ now: new Date(2026, 11, 31, 23, 59, 50) });
  await memory("Original");
  expect(host.textContent).toContain("Dec 25");
  expect(host.textContent).not.toContain("Dec 25, 2026");
  await act(() => {
    vi.advanceTimersByTime(20_000);
  });
  expect(host.textContent).toContain("Dec 25, 2026");
});

const memory = (text: string | null, id = "bot") =>
  act(async () =>
    root.render(
      <BotMemorySection
        environmentId={EnvironmentId.make("local")}
        bot={{ id, name: "Bot", threadId: "home" } as Bot}
        runtime={{
          botId: id,
          memory: text === null ? [] : [{ id: "note", at: "2026-12-25", text }],
          waiting: 0,
          watching: [],
        }}
        canEdit
        loaded
        failed={false}
      />,
    ),
  );
const field = () => host.querySelector("textarea");
const edit = () =>
  act(async () => host.querySelector<HTMLButtonElement>("[aria-label^=Edit]")!.click());
const write = (text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field(),
      text,
    );
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const save = () =>
  act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click(),
  );

it("keeps both versions across reopening, including an edit of a note deleted elsewhere", async () => {
  await memory("Original");
  await edit();
  write("My changes");
  await memory("Another bot", "other");
  expect(field()).toBeNull();
  await memory("Changed elsewhere");
  expect(field()?.value).toBe("My changes");
  expect(host.textContent).toContain("Changed elsewhere");
  await save();
  expect(run).not.toHaveBeenCalled();
  await memory(null);
  expect(field()?.value).toBe("My changes");
  expect(host.textContent).toContain("deleted");
  await save();
  expect(run).not.toHaveBeenCalled();
  act(() =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click(),
  );
  expect(field()).toBeNull();
});

it("an earlier save cannot close a later edit of the same bot note", async () => {
  const result = deferred<{ ok: boolean }>();
  run.mockReturnValueOnce(result.promise);
  await memory("Original");
  await edit();
  write("First");
  await save();
  act(() => root.render(null));
  await memory("Original");
  expect(field()?.value).toBe("First");
  write("Next");
  await act(async () => result.resolve({ ok: true }));
  expect(field()?.value).toBe("Next");
});

it("keeps a long paste for shortening instead of saving a clipped note", async () => {
  await edit();
  write("x".repeat(302));
  await save();
  expect(field()?.value).toHaveLength(302);
  expect(field()?.maxLength).toBe(-1);
  expect(host.textContent).toContain("2 over 300");
  expect(run).not.toHaveBeenCalled();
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

it("a kept note edit leaves the cursor in the message box when the notes load", async () => {
  await memory("Original");
  await edit();
  write("Half a thought");
  act(() => root.render(null));
  const messageBox = document.body.appendChild(document.createElement("textarea"));
  messageBox.focus();
  await memory("Original");
  expect(field()?.value).toBe("Half a thought");
  expect(document.activeElement).toBe(messageBox);
});
