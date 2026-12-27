// @effect-diagnostics nodeBuiltinImport:off - synchronous test fixtures, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, afterEach } from "vite-plus/test";

/**
 * Temp directories for one test file. Call once at the top of the file; each
 * directory the returned function makes is removed after the test that made it,
 * or after the last one with `sideBySide`, for tests that run at the same time.
 */
export function useTempDirs(options?: {
  readonly sideBySide?: boolean;
}): (prefix: string) => string {
  const made: Array<string> = [];
  const after = options?.sideBySide ? afterAll : afterEach;
  after(() => {
    for (const dir of made.splice(0)) {
      // Git may still tidy up a repository in there after its command has returned.
      NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  return (prefix) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
}
