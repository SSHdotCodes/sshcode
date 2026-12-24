import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { agentWorkerLimit } from "../../scripts/lib/vitest-max-workers.ts";
import {
  moduleCacheKeyPlugin,
  persistentTestCaches,
} from "../../scripts/lib/vitest-module-cache.ts";

export default defineConfig({
  plugins: [moduleCacheKeyPlugin()],
  test: {
    ...persistentTestCaches,
    ...agentWorkerLimit(),
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["../shared/src/testing/longTempDir.ts"],
  },
});
