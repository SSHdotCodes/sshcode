// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ServerSettingsError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ save: vi.fn(), alert: vi.fn() }));

vi.mock("react-native", () => ({ Alert: { alert: h.alert } }));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.save }));

import type { SettingsTarget } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWrites } from "./useSettingsWrites";

const targets = resolveMobileSettingsTargets(
  ["Mac", "Tower"].map((label) => ({
    environmentId: EnvironmentId.make(label),
    label,
    serverConfig: { settings: DEFAULT_SERVER_SETTINGS, environment: { capabilities: {} } },
  })) as unknown as ReadonlyArray<SettingsTarget>,
  null,
);
let root: Root;
let writes: ReturnType<typeof useSettingsWrites>;
const answers: Array<(result: unknown) => void> = [];

function Screen() {
  const current = useSettingsWrites(targets, false);
  return <button onClick={() => (writes = current)} />;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.alert.mockReset();
  answers.length = 0;
  h.save.mockReset().mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(() => root.render(<Screen />));
  read();
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const read = () => act(() => document.querySelector("button")!.click());
const full = AsyncResult.failure(
  Cause.fail(new ServerSettingsError({ settingsPath: "/s.json", operation: "write-file" })),
);
const saved = AsyncResult.success(DEFAULT_SERVER_SETTINGS);

it.each([
  [[full, full], "Setting not saved", ["Mac: ", "Tower: "]],
  [[saved, full], "Setting saved on some computers", ["Tower: "]],
] as const)(
  "shows a choice at once and says which computer refused it",
  async (results, title, names) => {
    await act(async () => writes.write({ balanceAccounts: true }));
    read();
    expect(writes.saving).toBe(true);
    expect(writes.displayTargets.map(({ settings }) => settings.balanceAccounts)).toEqual([
      true,
      true,
    ]);

    await act(async () => results.forEach((result, index) => answers[index]!(result)));
    read();
    expect(writes.saving).toBe(false);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith(title, expect.stringContaining("disk"));
    const message: string = h.alert.mock.calls[0]![1];
    expect(message.match(/^(Mac|Tower): /gm)).toEqual(names);
  },
);

it("says nothing when every computer saved it", async () => {
  await act(async () => writes.write({ balanceAccounts: true }));
  await act(async () => answers.forEach((answer) => answer(saved)));
  expect(h.alert).not.toHaveBeenCalled();
});
