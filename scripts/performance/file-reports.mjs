// Test preload for Node's fs.watch, including Effect's FileSystem.watch. No application imports it.
// From apps/server, for example:
// SSHCODE_TEST_FILE_REPORTS=drop NODE_OPTIONS="--import=$PWD/../../scripts/performance/file-reports.mjs" vp test run src/keybindings.test.ts --maxWorkers=2
// Use 20000 for reports twenty seconds late, or ENOSPC for a machine out of watches.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

const mode = process.env.SSHCODE_TEST_FILE_REPORTS;
if (mode) {
  const delay = Number(mode);
  if (
    mode !== "drop" &&
    mode !== "ENOSPC" &&
    !(Number.isSafeInteger(delay) && delay > 0 && delay <= 2147483647)
  )
    throw new Error("SSHCODE_TEST_FILE_REPORTS must be drop, ENOSPC or a delay in milliseconds.");

  const watch = NodeFS.watch;
  NodeFS.default.watch = (...args) => {
    if (mode === "ENOSPC")
      throw Object.assign(new Error("System limit for number of file watchers reached"), {
        code: mode,
      });
    const watcher = watch(...args);
    // Both the callback and later listeners receive the same change event.
    const emit = watcher.emit.bind(watcher);
    const pending = new Set();
    watcher.once("close", () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    });
    watcher.emit = (event, ...values) => {
      if (event !== "change") return emit(event, ...values);
      if (mode !== "drop") {
        const timer = setTimeout(() => {
          pending.delete(timer);
          emit(event, ...values);
        }, delay);
        timer.unref();
        pending.add(timer);
      }
      return watcher.listenerCount(event) > 0;
    };
    return watcher;
  };
  NodeModule.syncBuiltinESMExports();
}
