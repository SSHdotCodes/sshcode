// @effect-diagnostics nodeBuiltinImport:off - Runs against an existing production build like day.test.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "vite-plus/test";
import { build } from "./sandbox.ts";
import { playDeviceDays } from "./devices.ts";

it.runIf(process.env.WINDOW_BUILD || NodeFS.existsSync(NodePath.join(build, "index.html")))(
  "keeps drafts, answers and the winning rename across three competing clients",
  // Answer twice in the same chat we archived. The window wins, then the phone.
  async () => playDeviceDays([11552, 11204, 11205, 11206, 11207, 11213, 11229, 11292, 11527]),
  120000,
);

it.runIf(process.env.WINDOW_BUILD || NodeFS.existsSync(NodePath.join(build, "index.html")))(
  "Undo preserves the phone’s newer archive or settlement, even against an earlier computer",
  async () => playDeviceDays([1233000, 1233001, 1233002, 1233003, 1233004, 1233005], true),
  120000,
);
