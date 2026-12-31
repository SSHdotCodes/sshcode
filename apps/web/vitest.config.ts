import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { agentWorkerLimit } from "../../scripts/lib/vitest-max-workers";
import { persistentTestCaches } from "../../scripts/lib/vitest-module-cache";

// Keep all worker pools under --project unit, sharing the web app's Vite server.
export default defineConfig({
  test: {
    ...persistentTestCaches,
    ...agentWorkerLimit(),
    projects: ["./vite.config.ts"],
    // A line a finished test file still logs as its worker closes fails the whole run,
    // though every test passed. All other unhandled errors still count.
    onUnhandledError: (error) =>
      !(
        error.name === "EnvironmentTeardownError" &&
        error.message.includes('Closing rpc while "onUserConsoleLog" was pending')
      ),
  },
});
