// @effect-diagnostics nodeBuiltinImport:off -- synchronous fixture files mirror the launch-time lookup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";

import {
  forgetHeavyThreadCwd,
  heavyThreadOptedIn,
  rememberHeavyThreadCwd,
} from "./heavyInstructions.ts";

const tempDir = useTempDirs();

describe("heavy project opt-in", () => {
  it("reads only the thread workspace's t3.json", () => {
    const root = tempDir("t3-heavy-opt-in-");
    NodeFS.writeFileSync(NodePath.join(root, "t3.json"), '{ "heavy": true }');
    rememberHeavyThreadCwd("thread-heavy", root);
    const priorCliPath = process.env.T3CODE_CLI_PATH;
    process.env.T3CODE_CLI_PATH = "/test/t3";
    try {
      expect(heavyThreadOptedIn("thread-heavy")).toBe(true);
      expect(heavyThreadOptedIn("thread-other")).toBe(false);
      delete process.env.T3CODE_CLI_PATH;
      expect(heavyThreadOptedIn("thread-heavy")).toBe(false);
      process.env.T3CODE_CLI_PATH = "/test/t3";
    } finally {
      forgetHeavyThreadCwd("thread-heavy");
      if (priorCliPath === undefined) delete process.env.T3CODE_CLI_PATH;
      else process.env.T3CODE_CLI_PATH = priorCliPath;
    }
  });

  it("treats missing, malformed and false files as opted out", () => {
    const missing = tempDir("t3-heavy-missing-");
    const malformed = tempDir("t3-heavy-malformed-");
    const disabled = tempDir("t3-heavy-disabled-");
    NodeFS.writeFileSync(NodePath.join(malformed, "t3.json"), "{ not json");
    NodeFS.writeFileSync(NodePath.join(disabled, "t3.json"), '{ "heavy": false }');
    rememberHeavyThreadCwd("thread-missing", missing);
    rememberHeavyThreadCwd("thread-malformed", malformed);
    rememberHeavyThreadCwd("thread-disabled", disabled);
    try {
      expect(heavyThreadOptedIn("thread-missing")).toBe(false);
      expect(heavyThreadOptedIn("thread-malformed")).toBe(false);
      expect(heavyThreadOptedIn("thread-disabled")).toBe(false);
    } finally {
      forgetHeavyThreadCwd("thread-missing");
      forgetHeavyThreadCwd("thread-malformed");
      forgetHeavyThreadCwd("thread-disabled");
    }
  });
});
