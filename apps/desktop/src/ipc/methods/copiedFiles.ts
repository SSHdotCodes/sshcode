// @effect-diagnostics nodeBuiltinImport:off -- Writes the copies that Finder pastes from, like the media store.
// @effect-diagnostics globalDate:off -- The download mark holds the time, outside an Effect fiber.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { saveFileName } from "@t3tools/shared/saveFileName";

export async function droppedFileExecuteBits(path: string) {
  const info = await NodeFSP.stat(path);
  return info.isFile() ? info.mode & 0o111 : 0;
}

interface Incoming {
  readonly token: string;
  readonly directory: string;
  readonly file: NodeFSP.FileHandle;
  writing: Promise<void>;
}

const remove = (directory: string) => NodeFSP.rm(directory, { recursive: true, force: true });

/** Marks a file from elsewhere the way a browser marks a download, so macOS can warn on opening it. */
export const markDownloaded = (file: string) =>
  new Promise<void>((resolve) => {
    const seconds = Math.floor(Date.now() / 1000).toString(16);
    NodeChildProcess.execFile(
      "/usr/bin/xattr",
      ["-w", "com.apple.quarantine", `0081;${seconds};SSHCode;`, file],
      // Not every disk can hold the mark. The copy is still what was asked for.
      () => resolve(),
    );
  });

/**
 * Puts files on the clipboard. A file on this Mac goes there itself. The clipboard only names a
 * file, so one from elsewhere first gets a copy here, which stays until the next file replaces it.
 * The newest request wins: an older copy that is still arriving is dropped.
 */
export class CopiedFiles {
  private readonly putOnClipboard: (file: string) => Promise<void>;
  private readonly parent: string;
  private root: Promise<string> | null = null;
  private latest: string | null = null;
  private incoming: Incoming | null = null;
  private onClipboard: string | null = null;
  private closed = false;
  private clipboardQueue: Promise<void> = Promise.resolve();
  private readonly active = new Set<Promise<unknown>>();

  constructor(putOnClipboard: (file: string) => Promise<void>, parent = NodeOS.tmpdir()) {
    this.putOnClipboard = putOnClipboard;
    this.parent = parent;
  }

  private track<A>(work: Promise<A>): Promise<A> {
    this.active.add(work);
    void work.then(
      () => {
        this.active.delete(work);
      },
      () => {
        this.active.delete(work);
      },
    );
    return work;
  }

  /** False when `file` is not simply a file on this Mac, such as a link to one: then it needs a copy. */
  original(file: string): Promise<boolean> {
    return this.track(
      (async () => {
        if (this.closed || !NodePath.isAbsolute(file)) return false;
        const info = await NodeFSP.lstat(file).catch(() => null);
        if (info?.isFile() !== true || this.closed) return false;
        const token = NodeCrypto.randomUUID();
        this.latest = token;
        await this.receive(null);
        return this.replaceClipboard(token, file, null);
      })(),
    );
  }

  /** The token of a new, empty copy. */
  start(): Promise<string> {
    return this.track(
      (async () => {
        if (this.closed) throw new Error("Copy file is closed.");
        const token = NodeCrypto.randomUUID();
        this.latest = token;
        const directory = await this.createCopyDirectory(token);
        let file: NodeFSP.FileHandle;
        try {
          file = await NodeFSP.open(NodePath.join(directory, "incoming"), "wx", 0o600);
        } catch (error) {
          await remove(directory);
          throw error;
        }
        const incoming: Incoming = { token, directory, file, writing: Promise.resolve() };
        if (!this.closed && this.latest === token) await this.receive(incoming);
        else await this.discard(incoming);
        return token;
      })(),
    );
  }

  /** Adds to the end of the copy. False when a newer request took its place. */
  async write(token: string, bytes: Uint8Array): Promise<boolean> {
    const { incoming } = this;
    if (this.closed || incoming?.token !== token) return false;
    const writePromise = incoming.writing.then(() => incoming.file.appendFile(bytes));
    incoming.writing = writePromise.catch(() => undefined);
    try {
      await writePromise;
    } catch (error) {
      if (this.incoming === incoming) {
        if (this.latest === token) this.latest = null;
        await this.receive(null);
        throw error;
      }
    }
    return !this.closed && this.incoming === incoming;
  }

  /** The copy is whole and gets its name. False when a newer request took its place. */
  finish(token: string, name: string): Promise<boolean> {
    return this.track(
      (async () => {
        const { incoming } = this;
        if (this.closed || incoming?.token !== token) return false;
        this.incoming = null;
        try {
          await incoming.writing.catch(() => undefined);
          await incoming.file.close();
          const file = NodePath.join(incoming.directory, saveFileName(name));
          if (NodePath.dirname(file) !== incoming.directory) {
            throw new Error("Invalid file name.");
          }
          await NodeFSP.rename(NodePath.join(incoming.directory, "incoming"), file);
          await markDownloaded(file);
          if (await this.replaceClipboard(token, file, incoming.directory)) {
            return true;
          }
        } catch (error) {
          await remove(incoming.directory);
          throw error;
        }
        await remove(incoming.directory);
        return false;
      })(),
    );
  }

  private async ensureRoot(): Promise<string> {
    let pending = this.root;
    if (pending !== null) {
      const existing = await pending.catch(() => null);
      const info = existing === null ? null : await NodeFSP.lstat(existing).catch(() => null);
      if (existing !== null && info?.isDirectory() === true) return existing;
      if (this.root === pending) this.root = null;
    }
    pending = NodeFSP.mkdtemp(NodePath.join(this.parent, "sshcode-copied-")).catch((error) => {
      if (this.root === pending) this.root = null;
      throw error;
    });
    this.root = pending;
    return pending;
  }

  private async createCopyDirectory(token: string): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const root = await this.ensureRoot();
      const directory = NodePath.join(root, token);
      try {
        // Non-recursive: never follow a symlink planted where a cleaned-up root stood.
        await NodeFSP.mkdir(directory, { mode: 0o700 });
        return directory;
      } catch (error) {
        if (attempt === 0 && (error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          this.root = null;
          continue;
        }
        throw error;
      }
    }
    throw new Error("Could not create copy folder.");
  }

  /** Stops the copy of `token`, if it is still arriving. Without one: whichever is (app quit). */
  async drop(token?: string): Promise<void> {
    if (token === undefined) {
      this.closed = true;
      this.latest = null;
      await this.receive(null);
      while (this.active.size > 0) {
        await Promise.allSettled(this.active);
      }
      await this.clipboardQueue;
      if (this.onClipboard === null && this.root !== null) {
        const root = await this.root.catch(() => null);
        if (root !== null) await NodeFSP.rmdir(root).catch(() => undefined);
      }
      return;
    }
    if (this.latest === token) this.latest = null;
    if (this.incoming?.token === token) await this.receive(null);
  }

  private async receive(next: Incoming | null) {
    const previous = this.incoming;
    this.incoming = next;
    if (previous !== null) await this.discard(previous);
  }

  private async discard(incoming: Incoming) {
    await incoming.writing.catch(() => undefined);
    await incoming.file.close().catch(() => undefined);
    await remove(incoming.directory);
  }

  private replaceClipboard(
    token: string,
    file: string,
    directory: string | null,
  ): Promise<boolean> {
    const run = this.clipboardQueue.then(async () => {
      if (this.closed || this.latest !== token) return false;
      await this.putOnClipboard(file);
      // From here the clipboard names this file, so a late cancel or quit must not take it away.
      const previous = this.onClipboard;
      this.onClipboard = directory;
      if (previous !== null) await remove(previous).catch(() => undefined);
      return true;
    });
    this.clipboardQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
