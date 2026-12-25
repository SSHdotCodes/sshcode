// @effect-diagnostics nodeBuiltinImport:off - these looks are kept off Effect's file system on purpose.
/**
 * Paths on a local disk that were looked up again and again in the last seconds. The kernel holds
 * them in memory, so one more look takes a microsecond or two and no disk. Handing it to a file
 * thread instead costs the main thread more, and the answer waits for a turn of the event loop,
 * 10 to 40 ms on a server with many busy agents. One turn of an agent looks at the same few
 * folders, `.git` and the git program about sixty times.
 *
 * The answer itself is never remembered, only that asking is cheap.
 *
 * A place on a network drive never counts, also through a link that leads there: the kernel asks
 * the drive again each time, and one that hangs would stop the whole server.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NetworkDrives from "./NetworkDrives.ts";

const RECENT_MS = 10_000;
const MAX_PATHS = 2_000;

interface Look {
  at: number;
  /** When it was last found out where it leads, and all of the way there if it is local. */
  locatedAt: number;
  way: ReadonlyArray<string> | undefined;
  locating: boolean;
}

const MAX_LINKS = 40;

/**
 * The real places a look at the path comes by: every link on the way, wherever that leads, and
 * the place itself, there or not. Undefined when that cannot be told.
 */
const wayTo = async (path: string): Promise<ReadonlyArray<string> | undefined> => {
  if (!NodePath.isAbsolute(path)) return undefined;
  // The part of the path without links, which mostly is all of it or all but a missing file.
  let at = path;
  const names: Array<string> = [];
  while (at !== NodePath.dirname(at) && (await NodeFSP.realpath(at).catch(() => "")) !== at) {
    names.unshift(NodePath.basename(at));
    at = NodePath.dirname(at);
  }
  const way: Array<string> = [];
  let links = 0;
  for (let name = names.shift(); name !== undefined; name = names.shift()) {
    if (name === "" || name === ".") continue;
    if (name === "..") {
      // Stepping up leaves the folder we reached, which may itself lie on a network drive.
      way.push(at);
      at = NodePath.dirname(at);
      continue;
    }
    const next = NodePath.join(at, name);
    try {
      const target = await NodeFSP.readlink(next);
      way.push(next);
      if (++links > MAX_LINKS) return undefined;
      if (NodePath.isAbsolute(target)) at = "/";
      names.unshift(...target.split("/"));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Neither a link nor missing.
      if (code === "EINVAL") at = next;
      else
        return code === "ENOENT"
          ? [...way, next, ...(names.length > 0 ? [NodePath.join(next, ...names)] : [])]
          : undefined;
    }
  }
  return [...way, at];
};

export const make = (onLocalDisk: (realPath: string) => boolean) => {
  const looks = new Map<string, Look>();

  const locate = (path: string, look: Look) => {
    if (look.locating || performance.now() - look.locatedAt <= RECENT_MS) return;
    look.locating = true;
    void wayTo(path).then((way) => {
      look.locating = false;
      look.locatedAt = performance.now();
      look.way = way?.every(onLocalDisk) ? [...new Set([path, ...way])] : undefined;
    });
  };

  return {
    /** Whether a synchronous look at the path is as good as free right now. */
    has: (path: string) => {
      const look = looks.get(path);
      if (look?.way === undefined || performance.now() - look.locatedAt > 2 * RECENT_MS) {
        return false;
      }
      // A drive can have been mounted over any of it since.
      if (!look.way.every(onLocalDisk)) return false;
      locate(path, look);
      return true;
    },
    /**
     * Tells of a look that a file thread just answered, whatever the answer was. Not of one that
     * was given up: finding out where that path leads would hold another thread.
     */
    lookedUp: (path: string) => {
      if (!onLocalDisk(path)) return;
      const now = performance.now();
      const look = looks.get(path);
      if (look !== undefined && (look.locating || now - look.at < RECENT_MS)) {
        look.at = now;
        locate(path, look);
        return;
      }
      // Most paths are looked at once, which is not worth finding out where they lead.
      looks.delete(path);
      if (looks.size >= MAX_PATHS) looks.delete(looks.keys().next().value!);
      looks.set(path, { at: now, locatedAt: -Infinity, way: undefined, locating: false });
    },
  };
};

const paths = make(NetworkDrives.onLocalDisk);

export const { has, lookedUp } = paths;
