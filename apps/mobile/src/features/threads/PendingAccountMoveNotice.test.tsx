import { CommandId, ProviderInstanceId, RunId } from "@t3tools/contracts";
import type { ReactElement, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { PendingAccountMoveNotice } from "./PendingAccountMoveNotice";

vi.mock("react-native", () => ({ Pressable: "Pressable", View: "View" }));
vi.mock("../../components/AppText", () => ({ AppText: "Text" }));

it("shows the active wait reason and offers the switch action", () => {
  const onSwitch = vi.fn();
  const move = {
    requestId: CommandId.make("request"),
    sourceRunId: RunId.make("run"),
    accountName: "Work",
    modelSelection: { instanceId: ProviderInstanceId.make("codex_work"), model: "fixture" },
    requestedAtMs: 0,
    waitingForCommand: false,
  };
  const render = (waitingForCommand: boolean, canSwitch: boolean) => {
    const notice = PendingAccountMoveNotice({
      move: { ...move, waitingForCommand },
      canSwitch,
      onSwitch,
    }) as ReactElement<{
      children: [
        ReactElement<{ children: ReactNode[] }>,
        ReactElement<{
          children: ReactElement<{ children: string }>;
          disabled: boolean;
          onPress: () => void;
        }>,
      ];
    }>;
    const [label, button] = notice.props.children;
    return { label: label.props.children.join(""), button: button.props };
  };
  const waiting = render(false, true);
  expect(waiting.label).toBe("Switches to Work after this step");
  expect(waiting.button.children.props.children).toBe("Switch now");
  expect(waiting.button.disabled).toBe(false);
  waiting.button.onPress();
  expect(onSwitch).toHaveBeenCalledTimes(1);

  const background = render(true, false);
  expect(background.label).toBe("Switches to Work when the running command finishes");
  expect(background.button.disabled).toBe(true);
});
