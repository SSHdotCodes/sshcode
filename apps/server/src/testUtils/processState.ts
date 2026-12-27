import { vi } from "vite-plus/test";

// Only the setup file runs afresh for each test file in this worker. A single-file
// run has no server state to clear, so it needn't load the contracts and providers.
let hasPreviousFile = false;

async function resetServerState() {
  const { DEFAULT_AGENT_BEHAVIOR } = await import("@t3tools/contracts");
  const {
    registerAgentBehavior,
    registerGradingEnabled,
    registerRankedTaskKinds,
    registerRouterActive,
  } = await import("@t3tools/provider-core/server/orchestrationInstructions");
  const { publishAppMonitors } = await import("../monitors/appMonitorCounts.ts");

  // What services never take back, as the server keeps them for as long as it runs: the watched
  // chats, and the agents' instructions.
  publishAppMonitors([]);
  registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
  registerGradingEnabled(() => true);
  registerRankedTaskKinds(() => null);
  registerRouterActive(() => false);
}

/** Clear the previous file's services before collecting tests. Restore process changes at teardown. */
export async function rememberProcessState() {
  if (hasPreviousFile) await resetServerState();
  hasPreviousFile = true;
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
  };
}
