// @vitest-environment jsdom
import { CommandId, ProviderInstanceId, RunId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { PendingAccountMoveNotice } from "./PendingAccountMoveNotice";

it("shows the active wait reason and lets an operator switch now", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSwitch = vi.fn();
  const move = {
    requestId: CommandId.make("request"),
    sourceRunId: RunId.make("run"),
    accountName: "Work",
    modelSelection: { instanceId: ProviderInstanceId.make("codex_work"), model: "fixture" },
    requestedAtMs: 0,
    waitingForCommand: false,
  };
  try {
    act(() => root.render(<PendingAccountMoveNotice move={move} canSwitch onSwitch={onSwitch} />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Switches to Work after this step",
    );
    const button = host.querySelector("button")!;
    expect(button.textContent).toBe("Switch now");
    act(() => button.click());
    expect(onSwitch).toHaveBeenCalledTimes(1);

    act(() =>
      root.render(
        <PendingAccountMoveNotice
          move={{ ...move, waitingForCommand: true }}
          canSwitch={false}
          onSwitch={onSwitch}
        />,
      ),
    );
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Switches to Work when the running command finishes",
    );
    expect(button.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
