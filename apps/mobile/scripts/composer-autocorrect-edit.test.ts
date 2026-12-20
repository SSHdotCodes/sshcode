// @effect-diagnostics nodeBuiltinImport:off - Compiles and runs the native argument parsing directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// oxlint-disable-next-line t3code/no-global-process-runtime -- This native integration test uses the host Swift compiler.
describe.skipIf(NodeOS.platform() !== "darwin")("composer autocorrect edit from JS", () => {
  let directory: string;
  let executable: string;

  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-autocorrect-edit-test-"));
    executable = NodePath.join(directory, "autocorrect-edit-regression");
    const source = NodeFS.readFileSync(
      new URL("../modules/t3-composer-editor/ios/T3ComposerEditorModule.swift", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("struct ComposerAutocorrectEdit {");
    if (start === -1) throw new Error("ComposerAutocorrectEdit not found");
    const parser = NodePath.join(directory, "ComposerAutocorrectEdit.swift");
    NodeFS.writeFileSync(parser, `import Foundation\n${source.slice(start)}`);
    NodeChildProcess.execFileSync(
      "swiftc",
      [
        "-swift-version",
        "5",
        parser,
        NodeURL.fileURLToPath(
          new URL("./fixtures/ComposerAutocorrectEditRegression.swift", import.meta.url),
        ),
        "-o",
        executable,
      ],
      { timeout: 60_000, encoding: "utf8" },
    );
  }, 90_000);

  afterAll(() => {
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("reads the offsets the JS runtime sends as doubles", () => {
    expect(
      NodeChildProcess.spawnSync(executable, { encoding: "utf8", timeout: 15_000 }).stdout.trim(),
    ).toBe("passed");
  });
});
