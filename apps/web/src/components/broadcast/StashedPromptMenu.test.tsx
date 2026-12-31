// @vitest-environment jsdom
import { act, createRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const privacy = vi.hoisted(() => ({ on: false }));
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => privacy.on }));
vi.mock("../ui/menu", () => ({
  Menu: (props: { children: ReactNode }) => props.children,
  MenuTrigger: (props: { children: ReactNode }) => <span>{props.children}</span>,
  MenuPopup: (props: { children: ReactNode }) => props.children,
  MenuItem: (props: { children: ReactNode; onClick: () => void }) => (
    <button onClick={props.onClick}>{props.children}</button>
  ),
}));

import { type PromptStashEntry, usePromptStashStore } from "../../promptStashStore";
import { StashedPromptMenu } from "./StashedPromptMenu";

const entry = (id: string, prompt: string, extra: Partial<PromptStashEntry> = {}) => ({
  id,
  createdAt: "2026-12-27T20:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
  ...extra,
});

it("offers the stashed prompts that are only text, and keeps them stashed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const entries = [
    entry("text", "Commit what you have.\nThen stop."),
    entry("picture", "Like this one", { droppedImageNames: ["before.png"] }),
    entry("saving", "Still saving its picture", { pendingImageCount: 1 }),
    entry("blank", "  "),
  ];
  usePromptStashStore.setState({ entries });
  const onPick = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const show = () =>
    act(async () => root.render(<StashedPromptMenu onPick={onPick} textRef={createRef()} />));
  await show();
  const items = [...container.querySelectorAll("button")];
  expect(items).toHaveLength(1);
  await act(async () => items[0]!.click());
  expect(onPick).toHaveBeenCalledExactlyOnceWith("Commit what you have.\nThen stop.");
  expect(usePromptStashStore.getState().entries).toEqual(entries);

  privacy.on = true;
  await show();
  expect(container.textContent).toBe("");

  privacy.on = false;
  usePromptStashStore.setState({ entries: entries.slice(1) });
  await show();
  expect(container.textContent).toBe("");
  await act(async () => root.unmount());
  container.remove();
});
