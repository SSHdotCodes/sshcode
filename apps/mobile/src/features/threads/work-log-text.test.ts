import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { failedCommandExitCode, workLabelEllipsizeMode } from "./work-log-text";

describe("workLabelEllipsizeMode", () => {
  it("keeps a tool's action and the file name at the end of its path", () => {
    expect(workLabelEllipsizeMode("Read apps/web/src/components/chat/WorkLog.tsx", "tool")).toBe(
      "middle",
    );
    expect(workLabelEllipsizeMode("Edited C:\\repo\\src\\index.ts +2 more", "tool")).toBe("middle");
  });

  it("keeps the start of commands, prose and pathless labels", () => {
    expect(
      workLabelEllipsizeMode("pnpm vitest run apps/web/src/components/WorkLog.test.tsx", "command"),
    ).toBe("tail");
    expect(workLabelEllipsizeMode("Checked apps/web for the stale label", "prose")).toBe("tail");
    expect(workLabelEllipsizeMode("Searched the web", "tool")).toBe("tail");
  });

  it("keeps the newest words of a streaming thought", () => {
    expect(workLabelEllipsizeMode("Looking at apps/web/src next", "streaming-thought")).toBe(
      "head",
    );
  });
});

describe("failedCommandExitCode", () => {
  const command = (exitCode: number | undefined) =>
    ({ type: "command_execution", input: "pnpm test", exitCode }) as OrchestrationV2TurnItem;

  it("reports only a finished command's non-zero exit", () => {
    expect(failedCommandExitCode(command(2))).toBe(2);
    expect(failedCommandExitCode(command(0))).toBeNull();
    expect(failedCommandExitCode(command(undefined))).toBeNull();
    expect(failedCommandExitCode({ type: "reasoning", text: "" } as OrchestrationV2TurnItem)).toBe(
      null,
    );
  });
});
