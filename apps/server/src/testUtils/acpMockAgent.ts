// @effect-diagnostics nodeBuiltinImport:off - runs while a test file loads, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { Rolldown } from "vite-plus/pack";
import { afterAll } from "vite-plus/test";

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-acp-mock-agent-"));
afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

/**
 * `scripts/acp-mock-agent.ts` as a single file. Node loads hundreds of modules each time the script
 * itself starts, which took longer than most tests that start it. Built once per test file that
 * imports this.
 */
export const acpMockAgentPath = NodePath.join(directory, "acp-mock-agent.mjs");

const bundle = await Rolldown.rolldown({
  input: NodeURL.fileURLToPath(new URL("../../scripts/acp-mock-agent.ts", import.meta.url)),
  platform: "node",
  logLevel: "silent",
});
await bundle.write({ file: acpMockAgentPath, codeSplitting: false });
await bundle.close();
