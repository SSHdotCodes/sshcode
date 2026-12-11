// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";

import { linuxProcStatFields, makeLinuxCommandStdin } from "./linuxCommandStdin.ts";

const tempDir = useTempDirs();
const command = "modal app stop example";

function identity(pid: number, ppid: number, startTime = `${pid}0`) {
  return { pid, ppid, startTime, sid: 10, pgid: 10, executable: undefined };
}

function stat(process: ReturnType<typeof identity>, state = "S", cpu = "0") {
  const fields = Array<string>(20).fill("0");
  fields[0] = state;
  fields[1] = String(process.ppid);
  fields[2] = String(process.pgid);
  fields[3] = String(process.sid);
  fields[11] = cpu;
  fields[19] = process.startTime;
  return `${process.pid} (name with ) in it) ${fields.join(" ")}`;
}

function fixture(platform: NodeJS.Platform = "linux", arch = "x64") {
  const root = identity(10, 1);
  const shell = identity(20, 10);
  const modal = identity(30, 20);
  const files = new Map([
    ["/proc/10/stat", stat(root)],
    ["/proc/20/stat", stat(shell)],
    ["/proc/30/stat", stat(modal)],
    ["/proc/20/cmdline", `/bin/bash\0-lc\0${command}\0`],
    ["/proc/30/cmdline", "/venv/bin/python3\0/venv/bin/modal\0app\0stop\0example\0"],
    ["/proc/20/syscall", "61 0xffffffff"],
    ["/proc/30/syscall", arch === "arm64" ? "63 0x0 0x1000" : "0 0x0 0x1000"],
    ["/proc/20/fd/0", "pipe:[42]"],
    ["/proc/30/fd/0", "pipe:[42]"],
  ]);
  const signals: Array<{ pid: number; signal: string }> = [];
  const read = (path: string) => {
    const value = files.get(path);
    if (value === undefined) throw new Error("fixture has no such proc file");
    return value;
  };
  const inspector = makeLinuxCommandStdin({
    platform,
    arch,
    root: () => root,
    owned: () => [root, shell, modal],
    proc: { read, link: read, isFifo: (path) => read(path).startsWith("pipe:") },
    sendSignal: (wait, signal) => {
      signals.push({ pid: wait.pid, signal });
      return true;
    },
  });
  return { files, modal, shell, inspector, signals };
}

describe("Linux ACP command stdin evidence", () => {
  it.each(["x64", "arm64"])("signals the blocked command child on %s", (arch) => {
    const { inspector, signals } = fixture("linux", arch);
    const wait = inspector?.sample(command);
    expect(wait?.pid).toBe(30);
    expect(inspector!.signal(command, wait!, "SIGINT")).toBe(true);
    expect(signals).toEqual([{ pid: 30, signal: "SIGINT" }]);
  });

  it("recognizes the CLI after its shell execs the script interpreter", () => {
    const { files, inspector, modal } = fixture();
    files.delete("/proc/20/stat");
    files.set("/proc/30/stat", stat({ ...modal, ppid: 10 }));
    expect(inspector!.sample(command)?.pid).toBe(modal.pid);
  });

  it.each([
    ["quiet sleep", "/proc/30/syscall", "230 0x0 0x0"],
    ["a read on another fd", "/proc/30/syscall", "0 0x1 0x1000"],
    ["an unreadable syscall", "/proc/30/syscall", "running"],
    ["a file", "/proc/30/fd/0", "/tmp/input"],
    ["a private worker pipe", "/proc/30/fd/0", "pipe:[99]"],
    ["an unrelated foreground command", "/proc/20/cmdline", "/bin/bash\0-c\0sleep 600\0"],
  ])("ignores %s", (_name, path, value) => {
    const { files, inspector } = fixture();
    files.set(path, value);
    if (path === "/proc/20/cmdline") files.set("/proc/30/cmdline", "cat\0");
    expect(inspector!.sample(command)).toBeUndefined();
  });

  it("ignores a CPU-busy process and refuses escalation after CPU progress", () => {
    const { files, inspector, modal, signals } = fixture();
    const wait = inspector!.sample(command)!;
    files.set("/proc/30/stat", stat(modal, "R"));
    expect(inspector!.sample(command)).toBeUndefined();
    files.set("/proc/30/stat", stat(modal, "S", "1"));
    expect(inspector!.sample(command)?.key).not.toBe(wait.key);
    expect(inspector!.signal(command, wait, "SIGTERM")).toBe(false);
    expect(signals).toEqual([]);
  });

  it("excludes reparented processes and never signals a reused PID", () => {
    const { files, inspector, modal, signals } = fixture();
    const wait = inspector!.sample(command)!;
    files.set("/proc/30/stat", stat({ ...modal, ppid: 1 }));
    expect(inspector!.sample(command)).toBeUndefined();
    files.set("/proc/30/stat", stat({ ...modal, startTime: "9000" }));
    expect(inspector!.signal(command, wait, "SIGTERM")).toBe(false);
    expect(signals).toEqual([]);
  });

  it("does not treat a shell script's arguments as a shell command wrapper", () => {
    const { files, inspector } = fixture();
    files.set("/proc/20/cmdline", `/bin/bash\0/work/build.sh\0-c\0${command}\0`);
    files.set("/proc/30/cmdline", "cat\0");
    expect(inspector!.sample(command)).toBeUndefined();
  });

  it("uses the warning alone on macOS", () => {
    expect(fixture("darwin").inspector).toBeUndefined();
  });

  it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "ends a real fixture waiting at [y/N]",
    async () => {
      const fifo = NodePath.join(tempDir("acp-stdin-"), "stdin");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      const input = NodeFS.openSync(fifo, "r+");
      const line = "printf '[y/N]\\n'; read -r answer";
      const child = NodeChildProcess.spawn("/bin/sh", ["-c", line], {
        stdio: [input, "pipe", "ignore"],
      });
      const closed = new Promise((resolve, reject) => {
        child.once("exit", (code, signal) => resolve([code, signal]));
        child.once("error", reject);
      });
      try {
        const prompt = await new Promise<string>((resolve) => {
          child.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
        });
        expect(String(prompt).trim()).toBe("[y/N]");
        const owned = [process.pid, child.pid!].map((pid) => {
          const fields = linuxProcStatFields(NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8"));
          return identity(pid, Number(fields[1]), fields[19]);
        });
        const inspector = makeLinuxCommandStdin({
          platform: HostProcess.Platform.defaultValue(),
          arch: HostProcess.Architecture.defaultValue(),
          root: () => owned[0],
          owned: () => owned,
        });
        const wait = inspector?.sample(line);
        expect(wait?.pid).toBe(child.pid);
        expect(inspector!.signal(line, wait!, "SIGINT")).toBe(true);
        expect(await closed).toEqual([null, "SIGINT"]);
      } finally {
        NodeFS.closeSync(input);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
      }
    },
  );
});
