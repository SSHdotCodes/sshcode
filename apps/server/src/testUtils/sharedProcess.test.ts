// @effect-diagnostics nodeBuiltinImport:off - a small synchronous fixture for a config helper.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it, vi } from "vite-plus/test";

import { sharedProcessFiles } from "./sharedProcess.ts";

const tempDir = useTempDirs();

it("gives a file that changes its process, or replaces modules, a process of its own", () => {
  const root = tempDir("shared-process-");
  NodeFS.mkdirSync(NodePath.join(root, "src"));
  const files = {
    plain: "expect(process.platform === 'linux').toBe(true); process.env.HOME = '/tmp';",
    stubs: "vi.fn(); vi.spyOn(console, 'log'); vi.stubEnv('A', 'b');",
    mock: "vi.mock('../config.ts');",
    timers: "vi.useFakeTimers();",
    folder: "process.chdir('/');",
    listener: "process.on('exit', () => {});",
    platform: "Object.defineProperty(process, 'platform', { value: 'darwin' });",
    global: "globalThis.fetch = fake;",
    prototype: "Array.prototype.at = fake;",
    heap: "NodeV8.setFlagsFromString('--expose-gc');",
    asked: "// Needs a process of its own: it counts what the server keeps.",
  };
  for (const [name, source] of Object.entries(files))
    NodeFS.writeFileSync(NodePath.join(root, `src/${name}.test.ts`), source);
  vi.stubEnv("T3CODE_TEST_SHARE_ALL", "1");

  expect(sharedProcessFiles(root).toSorted()).toEqual(["src/plain.test.ts", "src/stubs.test.ts"]);
});
