// @effect-diagnostics nodeBuiltinImport:off - a vitest reporter, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Reporter, TestModule } from "vite-plus/test/node";

export interface FileTiming {
  readonly file: string;
  readonly passed: boolean;
  /** Ran in a process that other files used, too. */
  readonly shared: boolean;
  /** Setup files and imports, which vitest's own reports leave out of a file's time. */
  readonly loadSeconds: number;
  readonly testSeconds: number;
}

/** Appends one line of JSON per test file to T3CODE_TEST_TIMINGS. */
export default class FileTimingReporter implements Reporter {
  onTestModuleEnd(module: TestModule) {
    const { setupDuration, collectDuration, duration } = module.diagnostic();
    const { config } = module.project;
    const timing: FileTiming = {
      file: NodePath.relative(config.root, module.moduleId).replaceAll("\\", "/"),
      passed: module.state() !== "failed",
      shared: config.isolate === false,
      loadSeconds: (setupDuration + collectDuration) / 1000,
      testSeconds: duration / 1000,
    };
    NodeFS.appendFileSync(process.env.T3CODE_TEST_TIMINGS!, `${JSON.stringify(timing)}\n`);
  }
}
