import { expect, it, vi } from "vite-plus/test";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Observes the launcher's real child process.
import type * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A closed MCP stream is a Node duplex.
import * as NodeStream from "node:stream";
import * as Redacted from "effect/Redacted";

const launches = vi.hoisted(() => ({
  closed: [] as Array<Promise<void>>,
  missing: false,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options: NodeChildProcess.SpawnOptions) => {
      const child = actual.spawn(
        launches.missing ? "/nonexistent/sshcode-launcher" : command,
        args,
        options,
      );
      launches.closed.push(new Promise((resolve) => child.once("close", () => resolve())));
      return child;
    },
  };
});

const { launchTool } = await import("./connectedTool.ts");

const closedStream = () => {
  const stream = new NodeStream.PassThrough();
  stream.destroy();
  return stream;
};

it("a launch refused for a closed stream still stops tracking its process group", async () => {
  const before = process.listenerCount("exit");
  await expect(launchTool(["/bin/true"], Redacted.make("[]"), closedStream())).rejects.toThrow();
  await launches.closed.at(-1);
  expect(process.listenerCount("exit")).toBe(before);
});

it("a launcher that cannot start on a closed stream rejects instead of throwing", async () => {
  launches.missing = true;
  try {
    await expect(launchTool(["/bin/true"], Redacted.make("[]"), closedStream())).rejects.toThrow();
  } finally {
    launches.missing = false;
  }
});
