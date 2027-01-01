import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const consume = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => consume }));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

import { useResetCredit } from "./UsageLimits";

afterEach(() => vi.unstubAllGlobals());

it("warns that a credit may be spent when the reset reply is lost", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let remaining = 2;
  consume.mockReset().mockImplementation(async () => {
    remaining--;
    return AsyncResult.failure(Cause.interrupt());
  });
  function Reset() {
    const credit = useResetCredit(EnvironmentId.make("desk"), {
      instanceId: ProviderInstanceId.make("sample"),
    });
    return <button onClick={credit.redeem}>{credit.status ?? remaining}</button>;
  }
  let page!: ReturnType<typeof create>;
  try {
    await act(async () => {
      page = create(<Reset />);
    });
    const shown = () => page.root.findByType("button").children.join("");
    await act(async () => page.root.findByType("button").props.onClick());
    expect(shown()).toContain("Check your credits");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(shown()).toContain("Check your credits");
    await act(async () => page.update(<Reset key="reload" />));
    expect(shown()).toBe("1");
    expect(consume).toHaveBeenCalledOnce();
  } finally {
    await act(async () => page?.unmount());
    vi.useRealTimers();
  }
});

it("spends one reset credit for a double click, and another one when asked again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let answer!: (result: unknown) => void;
  consume.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  let credit!: ReturnType<typeof useResetCredit>;
  function Probe() {
    credit = useResetCredit(EnvironmentId.make("tower"), {
      instanceId: ProviderInstanceId.make("codex"),
    });
    return null;
  }
  let page!: ReturnType<typeof create>;
  await act(async () => {
    page = create(<Probe />);
  });
  await act(async () => void credit.redeem());
  await act(async () => void credit.redeem());
  expect(consume).toHaveBeenCalledTimes(1);

  await act(async () => answer({ _tag: "Success", value: { outcome: "reset" } }));
  await act(async () => void credit.redeem());
  expect(consume).toHaveBeenCalledTimes(2);
  await act(async () => page.unmount());
});
