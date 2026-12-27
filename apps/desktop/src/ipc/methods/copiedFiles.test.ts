// @effect-diagnostics nodeBuiltinImport:off -- Works on real files. The clipboard is a list.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";

import { CopiedFiles } from "./copiedFiles.ts";

const makeDirectory = useTempDirs();
const bytes = (text: string) => new TextEncoder().encode(text);

function setup() {
  const directory = makeDirectory("sshcode-copied-files-");
  const clipboard: string[] = [];
  const files = new CopiedFiles(async (file) => void clipboard.push(file), directory);
  return { directory, clipboard, files };
}

it("puts a file of this Mac on the clipboard itself, but no folder and no link to a file", async () => {
  const { directory, clipboard, files } = setup();
  const file = NodePath.join(directory, "report.pdf");
  await NodeFSP.writeFile(file, "report");
  await NodeFSP.symlink(file, NodePath.join(directory, "latest.pdf"));
  expect(await files.original(file)).toBe(true);
  for (const other of [
    directory,
    NodePath.join(directory, "latest.pdf"),
    NodePath.join(directory, "gone.pdf"),
    "report.pdf",
  ])
    expect(await files.original(other)).toBe(false);
  expect(clipboard).toEqual([file]);
});

it("puts a file from elsewhere on the clipboard only when it is whole, under its own safe name", async () => {
  const { directory, clipboard, files } = setup();
  const token = await files.start();
  await files.write(token, bytes("first "));
  await files.write(token, bytes("second"));
  expect(clipboard).toEqual([]);
  expect(await files.finish(token, "../Q3: plan.xlsx")).toBe(true);
  const [file] = clipboard;
  expect(NodePath.basename(file!)).toBe(".._Q3_ plan.xlsx");
  expect(file!.startsWith(directory)).toBe(true);
  expect(await NodeFSP.readFile(file!, "utf8")).toBe("first second");
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- The mark is macOS's own.
it.runIf(process.platform === "darwin")("marks a file from elsewhere as downloaded", async () => {
  const { clipboard, files } = setup();
  await files.finish(await files.start(), "install.command");
  const mark = NodeChildProcess.execFileSync(
    "/usr/bin/xattr",
    ["-p", "com.apple.quarantine", clipboard[0]!],
    { encoding: "utf8" },
  );
  expect(mark).toMatch(/^0081;[0-9a-f]+;SSHCode;/);
});

it("keeps the copy that can still be pasted, and removes it when the next one takes its place", async () => {
  const { directory, clipboard, files } = setup();
  await files.finish(await files.start(), "one.txt");
  const waiting = await files.start();
  expect(NodeFS.existsSync(clipboard[0]!)).toBe(true);
  await files.finish(waiting, "two.txt");
  expect(NodeFS.existsSync(clipboard[0]!)).toBe(false);
  const own = NodePath.join(directory, "own.txt");
  await NodeFSP.writeFile(own, "own");
  await files.original(own);
  expect(NodeFS.existsSync(clipboard[1]!)).toBe(false);
  await files.finish(await files.start(), "three.txt");
  expect(NodeFS.existsSync(own)).toBe(true);
});

it("lets the newest request have the clipboard", async () => {
  const { directory, clipboard, files } = setup();
  const [slow, newest] = await Promise.all([files.start(), files.start()]);
  expect(await files.write(slow, bytes("slow"))).toBe(false);
  expect(await files.finish(slow, "slow.txt")).toBe(false);
  await files.write(newest, bytes("new"));
  expect(await files.finish(newest, "new.txt")).toBe(true);
  expect(clipboard.map((file) => NodePath.basename(file))).toEqual(["new.txt"]);
  const stopped = await files.start();
  await files.drop(stopped);
  expect(await files.finish(stopped, "stopped.txt")).toBe(false);
  const [root] = (await NodeFSP.readdir(directory)).map((name) => NodePath.join(directory, name));
  expect(await NodeFSP.readdir(root!)).toEqual([
    NodePath.basename(NodePath.dirname(clipboard[0]!)),
  ]);
});

it("keeps the new clipboard file if the previous copy can no longer be removed", async () => {
  const { files, clipboard } = setup();
  await files.finish(await files.start(), "first.txt");
  const oldRoot = NodePath.dirname(NodePath.dirname(clipboard[0]!));
  await NodeFSP.rm(oldRoot, { recursive: true });
  // The old path can no longer be traversed. Cleaning it up now fails with ENOTDIR.
  await NodeFSP.writeFile(oldRoot, "unrelated");

  const token = await files.start();
  await files.write(token, bytes("new contents"));
  expect(await files.finish(token, "second.txt")).toBe(true);
  expect(await NodeFSP.readFile(clipboard[1]!, "utf8")).toBe("new contents");
  expect(await NodeFSP.readFile(oldRoot, "utf8")).toBe("unrelated");
});

it("never follows a symlink replacing the copy root directory", async () => {
  const { directory, clipboard, files } = setup();
  const outside = makeDirectory("sshcode-copied-outside-");
  await files.finish(await files.start(), "first.txt");
  const root = NodePath.dirname(NodePath.dirname(clipboard[0]!));
  await NodeFSP.rm(root, { recursive: true, force: true });
  await NodeFSP.symlink(outside, root);

  const token = await files.start();
  await files.write(token, bytes("safe"));
  expect(await files.finish(token, "second.txt")).toBe(true);
  expect(await NodeFSP.readdir(outside)).toEqual([]);
  expect(clipboard[1]!.startsWith(directory)).toBe(true);
  expect(await NodeFSP.readFile(clipboard[1]!, "utf8")).toBe("safe");
});

it("recovers after a transient root creation failure instead of staying poisoned", async () => {
  const missingParent = NodePath.join(makeDirectory("sshcode-copied-missing-"), "not-yet");
  const clipboard: string[] = [];
  const files = new CopiedFiles(async (file) => void clipboard.push(file), missingParent);

  await expect(files.start()).rejects.toThrow();
  await NodeFSP.mkdir(missingParent, { mode: 0o700 });

  const token = await files.start();
  await files.write(token, bytes("recovered"));
  expect(await files.finish(token, "ok.txt")).toBe(true);
  expect(await NodeFSP.readFile(clipboard[0]!, "utf8")).toBe("recovered");
});

it("cleans up the partial copy itself when a write fails with full disk", async () => {
  const { directory, files } = setup();
  const token = await files.start();
  const [root] = (await NodeFSP.readdir(directory)).map((name) => NodePath.join(directory, name));
  const incoming = (files as unknown as { incoming: { file: NodeFSP.FileHandle } }).incoming;
  incoming.file.appendFile = async () => {
    const error = new Error("ENOSPC: no space left on device, write") as NodeJS.ErrnoException;
    error.code = "ENOSPC";
    throw error;
  };

  await expect(files.write(token, bytes("too big"))).rejects.toThrow(/ENOSPC/);
  expect(await NodeFSP.readdir(root!)).toEqual([]);
  expect(await files.finish(token, "never.txt")).toBe(false);
});

it("serializes overlapping clipboard writes so an older copy cannot delete a newer clipboard file", async () => {
  const directory = makeDirectory("sshcode-copied-race-");
  const clipboard: string[] = [];
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let calls = 0;
  const files = new CopiedFiles(async (file) => {
    calls += 1;
    if (calls === 1) {
      firstStarted();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    clipboard.push(file);
  }, directory);

  const first = await files.start();
  await files.write(first, bytes("one"));
  const finishFirst = files.finish(first, "one.txt");
  await firstInFlight;

  const second = await files.start();
  await files.write(second, bytes("two"));
  const finishSecond = files.finish(second, "two.txt");

  releaseFirst();
  await Promise.all([finishFirst, finishSecond]);

  const active = clipboard.at(-1)!;
  expect(NodePath.basename(active)).toBe("two.txt");
  expect(NodeFS.existsSync(active)).toBe(true);
  expect(await NodeFSP.readFile(active, "utf8")).toBe("two");
  const [root] = (await NodeFSP.readdir(directory)).map((name) => NodePath.join(directory, name));
  expect(await NodeFSP.readdir(root!)).toEqual([NodePath.basename(NodePath.dirname(active))]);
});

it("does not let an older original() overwrite a newer copy after awaiting discard", async () => {
  const { directory, clipboard, files } = setup();
  const own = NodePath.join(directory, "own.txt");
  await NodeFSP.writeFile(own, "own");

  await files.start();
  const incoming = (files as unknown as { incoming: { file: NodeFSP.FileHandle } }).incoming;
  const realClose = incoming.file.close.bind(incoming.file);
  let releaseClose!: () => void;
  let closeStarted!: () => void;
  const closeWaiting = new Promise<void>((resolve) => {
    closeStarted = resolve;
  });
  incoming.file.close = async () => {
    closeStarted();
    await new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    return realClose();
  };

  const oldOriginal = files.original(own);
  await closeWaiting;

  const newer = await files.start();
  await files.write(newer, bytes("newer"));
  expect(await files.finish(newer, "newer.txt")).toBe(true);
  const newerFile = clipboard.at(-1)!;

  releaseClose();
  await oldOriginal;

  expect(clipboard.at(-1)).toBe(newerFile);
  expect(NodeFS.existsSync(newerFile)).toBe(true);
});

it("does not put a cancelled copy on the clipboard or leave files behind when dropped mid-finish or on quit", async () => {
  const { directory, clipboard, files } = setup();
  const token = await files.start();
  await files.write(token, bytes("cancel-me"));
  const finishing = files.finish(token, "cancelled.txt");
  await files.drop(token);
  expect(await finishing).toBe(false);
  expect(clipboard).toEqual([]);

  const starting = files.start().catch(() => "dropped");
  await files.drop();
  await starting;
  expect(await NodeFSP.readdir(directory)).toEqual([]);
});
