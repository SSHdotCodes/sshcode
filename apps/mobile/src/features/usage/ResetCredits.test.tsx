// @vitest-environment jsdom
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

type AlertButton = { text: string; onPress?: () => void };
const h = vi.hoisted(() => ({
  alert: vi.fn<(title: string, message: string, buttons: AlertButton[]) => void>(),
  consume: vi.fn(async () => ({ _tag: "Success", value: { outcome: "reset" } })),
}));
const Box = vi.hoisted(() => (props: { children?: ReactNode }) => <div>{props.children}</div>);
vi.mock("react-native", () => ({
  Alert: { alert: h.alert },
  Pressable: (props: { children: ReactNode; onPress: () => void }) => (
    <button type="button" onClick={props.onPress}>
      {props.children}
    </button>
  ),
  View: Box,
}));
vi.mock("../../components/AppText", () => ({ AppText: Box }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../state/environment-labels", () => ({ useEnvironmentDisplayLabels: () => new Map() }));
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.consume }));
vi.mock("../threads/use-visible-second-clock", () => ({ useVisibleMinuteClock: () => 0 }));

import { ResetCredits } from "./UsageLimitsSection";

afterEach(() => vi.unstubAllGlobals());

it("asks once for two quick taps, and again after an answer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() =>
    root.render(
      <ResetCredits
        environmentId={EnvironmentId.make("mac")}
        input={{ instanceId: ProviderInstanceId.make("codex") }}
        credits={{ availableCount: 2 }}
        now={0}
      />,
    ),
  );
  const tap = () => host.querySelector("button")!.click();
  const answer = (text: string) =>
    act(async () => h.alert.mock.lastCall![2].find((button) => button.text === text)!.onPress?.());
  tap();
  tap();
  expect(h.alert).toHaveBeenCalledOnce();
  await answer("Cancel");
  expect(h.consume).not.toHaveBeenCalled();
  tap();
  expect(h.alert).toHaveBeenCalledTimes(2);
  await answer("Use credit");
  expect(h.consume).toHaveBeenCalledOnce();
  act(() => root.unmount());
});
