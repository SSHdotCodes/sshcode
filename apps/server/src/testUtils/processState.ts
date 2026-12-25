import { DEFAULT_AGENT_BEHAVIOR } from "@t3tools/contracts";
import {
  registerAgentBehavior,
  registerGradingEnabled,
  registerRankedTaskKinds,
  registerRouterActive,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { vi } from "vite-plus/test";

import { publishAppMonitors } from "../monitors/appMonitorCounts.ts";

/** Remembers what a test file starts with; the returned function brings that back. */
export function rememberProcessState(): () => void {
  const environment = { ...process.env };
  const directory = process.cwd();
  return () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (process.cwd() !== directory) process.chdir(directory);
    for (const name of Object.keys(process.env)) {
      if (!(name in environment)) delete process.env[name];
    }
    for (const [name, value] of Object.entries(environment)) {
      if (process.env[name] !== value) process.env[name] = value;
    }
    // What services never take back, as the server keeps them for as long as it runs: the watched
    // chats, and the agents' instructions.
    publishAppMonitors([]);
    registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
    registerGradingEnabled(() => true);
    registerRankedTaskKinds(() => null);
    registerRouterActive(() => false);
  };
}
