// @effect-diagnostics nodeBuiltinImport:off - Compiles and runs the native expiry rules directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const source = NodeFS.readFileSync(
  new URL(
    "../modules/t3-native-controls/ios/T3WorkspaceOrientationSubscriber.swift",
    import.meta.url,
  ),
  "utf8",
);

function slice(from: string): string {
  const start = source.indexOf(from);
  if (start === -1) throw new Error(`${from} not found`);
  return source.slice(start, source.indexOf("\n}\n", start) + 3);
}

it("never asks for notification permission or logs from the expiry warning", () => {
  const helper = slice("actor T3BuildExpiryWarning") + slice("enum T3BuildExpiry {");
  expect(helper).not.toMatch(/requestAuthorization|print\(|NSLog|os_log|Logger/);
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- This native integration test uses the host Swift compiler.
describe.skipIf(NodeOS.platform() !== "darwin")("build expiry warning rules", () => {
  let directory: string;
  let executable: string;

  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-build-expiry-test-"));
    executable = NodePath.join(directory, "build-expiry-regression");
    const rules = NodePath.join(directory, "T3BuildExpiry.swift");
    NodeFS.writeFileSync(rules, `import Foundation\n${slice("enum T3BuildExpiry {")}`);
    NodeChildProcess.execFileSync(
      "swiftc",
      [
        "-swift-version",
        "5",
        // Date.FormatStyle needs macOS 12.
        "-target",
        // oxlint-disable-next-line t3code/no-global-process-runtime -- The host compiler needs the host architecture.
        `${NodeOS.arch() === "arm64" ? "arm64" : "x86_64"}-apple-macos13`,
        rules,
        NodeURL.fileURLToPath(
          new URL("./fixtures/BuildExpiryWarningRegression.swift", import.meta.url),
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

  it.each([
    ["parse", "reads ExpirationDate from a profile's CMS envelope and rejects oversized files"],
    ["bundle", "uses the earliest app or extension profile and skips apps without one"],
    ["schedule", "warns two days ahead, or a minute after opening inside the window"],
    ["plan", "repairs missing reminders before their due date and never repeats one after it"],
    ["message", "names the expiry day and time in the device locale"],
  ])("%s: %s", (name) => {
    expect(
      NodeChildProcess.execFileSync(executable, [name], {
        encoding: "utf8",
        timeout: 15_000,
      }).trim(),
    ).toBe("passed");
  });
});
