// @effect-diagnostics nodeBuiltinImport:off - a one-off maintenance script with no
// Effect runtime; it only spawns vitest and reads and writes a few files.
// Run with: node apps/server/scripts/update-test-shard-weights.ts [TIMINGS...]
// Runs the whole server suite once, or reads what src/testUtils/fileTimingReporter.ts wrote during
// earlier runs, and records two things for the runs after it:
// - how long each test file takes, imports included, so groups of the suite take equally long
//   (src/testUtils/weightedShardSequencer.ts);
// - which files can share one process (src/testUtils/sharedProcess.ts). Every file that is not
//   ruled out does so in this run, in random order. A slow file, or one that fails, gets its own.
// Rerun it when one group takes much longer than the others, or after many new test files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { FileTiming } from "../src/testUtils/fileTimingReporter.ts";

// Files faster than this are all treated alike, which keeps the weights file short.
const MIN_RECORDED_SECONDS = 1;
// A slower file gains little from sharing.
const MAX_SHARED_SECONDS = 20;

const serverDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const testUtils = NodePath.join(serverDir, "src/testUtils");

const readTimings = (path: string) =>
  NodeFS.readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line): FileTiming => JSON.parse(line));

const runSuite = () => {
  const reportDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-test-report-"));
  const reportPath = NodePath.join(reportDir, "timings.ndjson");
  const reporters = ["default", "./src/testUtils/fileTimingReporter.ts"];
  // `node --run` puts the package's own `vp` on PATH, on every platform. Failing
  // tests still report their duration, so the exit code is not checked.
  NodeChildProcess.spawnSync(
    process.execPath,
    ["--run", "test", "--", ...reporters.map((reporter) => `--reporter=${reporter}`)],
    {
      cwd: serverDir,
      stdio: "inherit",
      env: {
        ...process.env,
        T3CODE_TEST_SHARE_ALL: String(process.pid),
        T3CODE_TEST_TIMINGS: reportPath,
      },
    },
  );
  const timings = readTimings(reportPath);
  NodeFS.rmSync(reportDir, { recursive: true, force: true });
  return timings;
};

const recorded = process.argv.slice(2);
const timings = (recorded.length > 0 ? recorded.flatMap(readTimings) : runSuite()).toSorted(
  (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
);

const canShare = (timing: FileTiming) =>
  timing.shared && timing.passed && timing.testSeconds < MAX_SHARED_SECONDS;
const write = (name: string, value: unknown) =>
  NodeFS.writeFileSync(NodePath.join(testUtils, name), `${JSON.stringify(value, null, 2)}\n`);

write(
  "sharedProcessFiles.json",
  timings.filter(canShare).map(({ file }) => file),
);

// A file that shared the process here and will not from now on imports everything by itself again.
const ownImports = timings.filter(({ shared }) => !shared).map(({ loadSeconds }) => loadSeconds);
const usualImport = ownImports.toSorted((a, b) => a - b)[Math.floor(ownImports.length / 2)] ?? 0;
write(
  "shardWeights.json",
  Object.fromEntries(
    timings
      .map((timing) => {
        const load =
          timing.shared && !canShare(timing)
            ? Math.max(timing.loadSeconds, usualImport)
            : timing.loadSeconds;
        return [timing.file, Math.round((load + timing.testSeconds) * 10) / 10] as const;
      })
      .filter(([, seconds]) => seconds >= MIN_RECORDED_SECONDS),
  ),
);
