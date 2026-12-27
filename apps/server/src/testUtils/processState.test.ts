import {
  orchestrationInstructionsFor,
  registerRouterActive,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { expect, it, vi } from "vite-plus/test";

import { appMonitorThreadIds, publishAppMonitors } from "../monitors/appMonitorCounts.ts";
import { rememberProcessState } from "./processState.ts";

it("gives the next file the environment, chats and agent instructions this one started with", async () => {
  const instructions = orchestrationInstructionsFor("thread");
  const { HOME } = process.env;
  const restore = await rememberProcessState();

  registerRouterActive(() => true);
  publishAppMonitors([
    {
      monitorId: "monitor",
      threadId: "watched",
      description: "a log",
    },
  ]);
  vi.spyOn(performance, "now").mockReturnValue(-1);
  process.env.HOME = "/made-up";
  process.env.T3CODE_MADE_UP = "1";
  expect(orchestrationInstructionsFor("thread")).not.toBe(instructions);

  restore();
  await rememberProcessState();
  expect(orchestrationInstructionsFor("thread")).toBe(instructions);
  expect(appMonitorThreadIds()).toEqual([]);
  expect(performance.now()).not.toBe(-1);
  expect(process.env.HOME).toBe(HOME);
  expect(process.env.T3CODE_MADE_UP).toBeUndefined();
});
