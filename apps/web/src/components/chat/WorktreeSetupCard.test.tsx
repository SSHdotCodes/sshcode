// @vitest-environment jsdom
import {
  CommandId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { WorktreeSetupCard } from "./WorktreeSetupCard";
import { PendingAccountMoveNotice } from "./PendingAccountMoveNotice";

it("hides setup details, output and account notices when another window switches privacy on", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const host = document.createElement("div");
  const root = createRoot(host);
  const snapshot: WorktreeSetupSnapshot = {
    threadId: ThreadId.make("test"),
    phase: "failed",
    sequence: 1,
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:00:01Z",
    branch: "zuqbranch",
    baseRef: "zuqbase",
    worktreePath: "/work/zuqfolder",
    setupScript: { name: "zuqscript", command: "./zuqcommand", terminalId: "setup" },
    stages: [
      {
        id: "setup-script",
        status: "failed",
        startedAt: null,
        endedAt: null,
        percent: null,
        detail: "exited with 1",
        tail: ["Could not open zuqfile"],
      },
    ],
    error: "Missing zuqfile",
  };
  try {
    await act(async () =>
      root.render(
        <>
          <PendingAccountMoveNotice
            move={{
              requestId: CommandId.make("request"),
              sourceRunId: RunId.make("run"),
              modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
              accountName: "OpenRouter · Zuqaccount",
              requestedAtMs: 0,
              waitingForCommand: true,
            }}
            canSwitch
            onUndo={undefined}
            onSwitch={vi.fn()}
          />
          <WorktreeSetupCard
            snapshot={snapshot}
            onCancel={null}
            onWorkLocally={null}
            onOpenTerminal={null}
          />
        </>,
      ),
    );
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    for (const name of [
      "zuqbranch",
      "zuqbase",
      "zuqfolder",
      "zuqscript",
      "zuqcommand",
      "zuqfile",
      "Zuqaccount",
    ])
      expect(host.textContent).toContain(name);
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(host.innerHTML).not.toMatch(/zuq/i);
    expect(host.textContent).toContain("exited with 1");
    expect(host.textContent).toContain("OpenRouter · Account ");
  } finally {
    act(() => root.unmount());
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
