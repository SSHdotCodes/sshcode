// @effect-diagnostics nodeBuiltinImport:off -- Node opendir supports bounded entry iteration; Effect readDirectory materializes the entire directory.
// @effect-diagnostics globalDate:off -- Expiration and page CPU budgets use wall time inside the native async iterator, independent of Effect TestClock.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";
import type {
  AgentSessionSource,
  NativeSessionDiscoverInput,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { NativeSessionError } from "@t3tools/contracts";
import { isCompressedTranscript, openRegularFileReadOnly } from "../usage/usageTranscriptReader.ts";

export interface NativeSessionRoot {
  readonly directory: string;
  readonly provider: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
}
export interface NativeSessionFile extends NativeSessionRoot {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly device?: number;
  readonly inode?: number;
}
export interface NativeSessionHead {
  readonly nativeId: string;
  readonly cwd: string;
  readonly title: string;
  readonly firstPrompt: string;
}

/**
 * Whether a Claude file holds a subagent's work. Older versions put it beside the session that it
 * belongs to, whose id it also carries.
 */
export const isClaudeSubagentFile = (name: string) => name.startsWith("agent-");

/** Walk entries lazily, including empty directories, so each request can yield. Never follow symlinks. */
async function* walk(
  root: NativeSessionRoot,
  directory = root.directory,
  depth = 0,
): AsyncGenerator<NativeSessionFile | null> {
  const dir = await NodeFSP.opendir(directory).catch(() => null);
  if (!dir) return;
  try {
    for await (const entry of dir) {
      yield null;
      const filePath = NodePath.join(directory, entry.name);
      if (entry.isDirectory() && depth < 6 && entry.name !== "subagents") {
        yield* walk(root, filePath, depth + 1);
      } else if (
        entry.isFile() &&
        !(root.provider === "claudeAgent" && isClaudeSubagentFile(entry.name)) &&
        (entry.name.endsWith(".jsonl") || isCompressedTranscript(entry.name))
      ) {
        const info = await NodeFSP.stat(filePath).catch(() => null);
        if (info?.isFile())
          yield {
            ...root,
            filePath,
            mtimeMs: info.mtime.getTime(),
            size: info.size,
            device: info.dev,
            inode: info.ino,
          };
      }
    }
  } finally {
    await dir.close().catch(() => undefined);
  }
}

function compareFiles(a: NativeSessionFile, b: NativeSessionFile) {
  return b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath);
}

/** Maintain newest-first ordering incrementally instead of sorting an unbounded inventory in one page. */
function pushFile(heap: NativeSessionFile[], file: NativeSessionFile) {
  heap.push(file);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compareFiles(heap[parent]!, file) <= 0) break;
    heap[index] = heap[parent]!;
    index = parent;
  }
  heap[index] = file;
}
function popFile(heap: NativeSessionFile[]): NativeSessionFile | null {
  const first = heap[0] ?? null;
  const last = heap.pop();
  if (heap.length === 0 || !last) return first;
  let index = 0;
  while (index * 2 + 1 < heap.length) {
    let child = index * 2 + 1;
    if (child + 1 < heap.length && compareFiles(heap[child + 1]!, heap[child]!) < 0) child++;
    if (compareFiles(last, heap[child]!) <= 0) break;
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = last;
  return first;
}

interface Snapshot {
  readonly walker: AsyncGenerator<NativeSessionFile | null>;
  readonly files: NativeSessionFile[];
  readonly seen: Set<string>;
  query: string;
  inventoryDone: boolean;
  currentFile: NativeSessionFile | null;
  reader: AsyncGenerator<NativeSessionHead | null> | null;
  expiresAt: number;
}

interface IndexedSessionPage {
  readonly sessions: ReadonlyArray<{
    readonly sessionKey: string;
    readonly file: NativeSessionFile;
    readonly head: NativeSessionHead;
  }>;
  readonly nextCursor: string | null;
  readonly scanning: boolean;
}

/** The index owns only read handles and expiring snapshots; native homes are never written. */
export class NativeSessionIndex {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly cursors = new Map<
    string,
    { readonly snapshotId: string; page?: Promise<IndexedSessionPage> }
  >();
  private readonly selections = new Map<
    string,
    { file: NativeSessionFile; head: NativeSessionHead; expiresAt: number }
  >();
  private readonly readHead: (file: NativeSessionFile) => AsyncGenerator<NativeSessionHead | null>;
  constructor(readHead: (file: NativeSessionFile) => AsyncGenerator<NativeSessionHead | null>) {
    this.readHead = readHead;
  }

  async close() {
    for (const snapshot of this.snapshots.values()) {
      await snapshot.walker.return(undefined);
      await snapshot.reader?.return(undefined);
    }
    this.snapshots.clear();
    this.cursors.clear();
    this.selections.clear();
  }

  async discover(
    input: NativeSessionDiscoverInput,
    roots: readonly NativeSessionRoot[],
  ): Promise<IndexedSessionPage> {
    const now = Date.now();
    for (const [key, snapshot] of this.snapshots) {
      if (snapshot.expiresAt < now || (!input.cursor && this.snapshots.size >= 8)) {
        await snapshot.walker.return(undefined);
        await snapshot.reader?.return(undefined);
        this.snapshots.delete(key);
      }
    }
    for (const [key, selected] of this.selections)
      if (selected.expiresAt < now) this.selections.delete(key);
    for (const [key, cursor] of this.cursors)
      if (!this.snapshots.has(cursor.snapshotId)) this.cursors.delete(key);
    const cursor = input.cursor ? this.cursors.get(input.cursor) : undefined;
    if (input.cursor && !cursor) throw new NativeSessionError({ reason: "expired" });
    const snapshotId = cursor?.snapshotId ?? NodeCrypto.randomUUID();
    let snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) {
      if (input.cursor) throw new NativeSessionError({ reason: "expired" });
      async function* walkRoots() {
        for (const root of roots) yield* walk(root);
      }
      snapshot = {
        walker: walkRoots(),
        files: [],
        seen: new Set(),
        query: input.query?.trim().toLowerCase() ?? "",
        inventoryDone: false,
        currentFile: null,
        reader: null,
        expiresAt: now + 300_000,
      };
      this.snapshots.set(snapshotId, snapshot);
    }
    if (input.query !== undefined && snapshot.query !== input.query.trim().toLowerCase())
      throw new NativeSessionError({ reason: "expired" });
    snapshot.expiresAt = now + 300_000;
    if (cursor?.page) return cursor.page;
    // Reading advances the snapshot. A retry while the disk is still answering
    // must share that read just like a retry after the page arrives.
    const page = this.readPage(snapshotId, snapshot, input, now);
    if (cursor) cursor.page = page;
    try {
      return await page;
    } catch (error) {
      if (cursor) delete cursor.page;
      throw error;
    }
  }

  private async readPage(
    snapshotId: string,
    snapshot: Snapshot,
    input: NativeSessionDiscoverInput,
    now: number,
  ): Promise<IndexedSessionPage> {
    const sessions: Array<{
      sessionKey: string;
      file: NativeSessionFile;
      head: NativeSessionHead;
    }> = [];
    // A head reader yields after each 32 KiB chunk. Inventory yields after each directory entry.
    // This bounds I/O, parsing and response size independently of the home directory's age/size.
    for (let operations = 0; operations < 256 && Date.now() - now < 150; operations++) {
      if (!snapshot.inventoryDone) {
        const next = await snapshot.walker.next();
        if (next.done) {
          snapshot.inventoryDone = true;
        } else if (next.value) pushFile(snapshot.files, next.value);
        continue;
      }
      const file = snapshot.currentFile ?? popFile(snapshot.files);
      snapshot.currentFile = file;
      if (!file) break;
      snapshot.reader ??= this.readHead(file);
      const next = await snapshot.reader.next();
      if (!next.done && next.value === null) continue;
      await snapshot.reader.return(undefined);
      snapshot.reader = null;
      snapshot.currentFile = null;
      if (next.done || !next.value) continue;
      const head = next.value;
      const identity = `${file.providerInstanceId}\0${head.nativeId}`;
      if (snapshot.seen.has(identity)) continue;
      snapshot.seen.add(identity);
      if (
        snapshot.query &&
        ![head.title, head.firstPrompt, head.cwd].some((s) =>
          s.toLowerCase().includes(snapshot.query),
        )
      )
        continue;
      const sessionKey = NodeCrypto.randomUUID();
      this.selections.set(sessionKey, { file, head, expiresAt: now + 300_000 });
      while (this.selections.size > 512)
        this.selections.delete(this.selections.keys().next().value!);
      sessions.push({ sessionKey, file, head });
      if (sessions.length >= Math.max(1, Math.min(50, input.limit ?? 30))) break;
    }
    const more =
      !snapshot.inventoryDone || snapshot.currentFile !== null || snapshot.files.length > 0;
    const nextCursor = more ? NodeCrypto.randomUUID() : null;
    const page = {
      sessions,
      nextCursor,
      scanning: !snapshot.inventoryDone || (more && sessions.length === 0),
    };
    if (nextCursor) this.cursors.set(nextCursor, { snapshotId });
    while (this.cursors.size > 32) this.cursors.delete(this.cursors.keys().next().value!);
    return page;
  }

  async selection(sessionKey: string) {
    const selected = this.selections.get(sessionKey);
    if (!selected || selected.expiresAt < Date.now())
      throw new NativeSessionError({ reason: "expired" });
    const info = await NodeFSP.stat(selected.file.filePath).catch(() => null);
    if (!info?.isFile()) throw new NativeSessionError({ reason: "unreadable" });
    return { ...selected, currentMtimeMs: info.mtime.getTime() };
  }
}

const CHUNK_BYTES = 32 * 1024;

async function* storedChunks(handle: NodeFSP.FileHandle, size: number): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < size;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

/**
 * The text of a session file from its start, as far as it was written when it was listed. Codex
 * compresses the sessions it has not used for a while.
 */
export async function* nativeSessionChunks(
  handle: NodeFSP.FileHandle,
  file: NativeSessionFile,
): AsyncGenerator<Buffer> {
  const stored = storedChunks(handle, file.size);
  // `pipeline` ends the text with an error when the file cannot be read.
  yield* isCompressedTranscript(file.filePath)
    ? NodeStream.pipeline(
        stored,
        NodeZlib.createZstdDecompress({ chunkSize: CHUNK_BYTES }),
        () => {},
      )
    : stored;
}

const TAIL_BYTES = 512 * 1024;

/** The terminal may still append to the listed file, or replace it with another session. */
export function isListedSessionFile(file: NativeSessionFile, opened: NodeFS.Stats) {
  return (
    opened.size >= file.size &&
    (file.device === undefined || opened.dev === file.device) &&
    (file.inode === undefined || opened.ino === file.inode)
  );
}

/** Read only complete tail records. The head supplies identity even when the tail starts mid-turn. */
export async function readNativeSessionTail(file: NativeSessionFile) {
  const handle = await openRegularFileReadOnly(file.filePath);
  if (!handle) throw new NativeSessionError({ reason: "unreadable" });
  try {
    const info = await handle.stat();
    if (!isListedSessionFile(file, info)) throw new NativeSessionError({ reason: "changed" });
    if (isCompressedTranscript(file.filePath)) {
      let tail = Buffer.alloc(0);
      let chunks: Buffer[] = [];
      let length = 0;
      const join = () => {
        const all = Buffer.concat([tail, ...chunks]);
        tail = all.subarray(Math.max(0, all.length - TAIL_BYTES));
        chunks = [];
      };
      for await (const chunk of nativeSessionChunks(handle, file)) {
        chunks.push(chunk);
        length += chunk.length;
        if (chunks.length === 32) join();
      }
      join();
      return completeRecords(tail, length > TAIL_BYTES);
    }
    const start = Math.max(0, info.size - TAIL_BYTES);
    const buffer = Buffer.alloc(Math.min(info.size, TAIL_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return completeRecords(buffer.subarray(0, bytesRead), start > 0);
  } finally {
    await handle.close();
  }
}

function completeRecords(tail: Buffer, truncated: boolean) {
  const text = tail.toString("utf8");
  return { contents: truncated ? text.slice(text.indexOf("\n") + 1) : text, truncated };
}
