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
  },
});
