// @effect-diagnostics nodeBuiltinImport:off -- The scan runs in a worker thread, off the server's event loop.
import * as NodeWorkerThreads from "node:worker_threads";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CheckoutUseError extends Schema.TaggedError<CheckoutUseError>()("CheckoutUseError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface FolderQuery {
  /** Every place the folder is or was at. A process that only mentions its name counts, too. */
  readonly directories: ReadonlyArray<string>;
}

/** Run off the server event loop. The packaged app has no separate worker file. */
const source = String.raw`
// Electron shows an .asar file as a folder, and following a path to one that is missing fails with an
// error of its own. The app names its archive in its arguments, so every scan there ended unclear.
process.noAsar = true;
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
// Most words are no path at all, and saying so is slow with a trace of where it was found out.
Error.stackTraceLimit = 0;

/** Such a path leads to nothing right now. Any other error says that it could not be followed. */
const MISSING = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];
// macOS takes any letter case. Folding everywhere can only find more users of a folder.
const fold = (text) => text.normalize("NFC").toLowerCase();

/**
 * The programs a session is made of. They always hide, so they cannot count as unclear. What they
 * start is looked at itself, or by its arguments alone if sudo runs it as somebody else.
 */
const SESSION = /^(?:systemd|\(sd-pam\)|sshd(?:-session)?|ssh-agent|sudo)$/;
/**
 * A browser's sandboxed parts hide, too, whatever app it is in. They run no script and name their
 * program, all in one argument. These are Chromium's own kinds: a program's "worker" is none.
 */
const BROWSER_PART = / --type=(?:zygote|renderer|gpu-process|utility|broker|ppapi|nacl-loader|crashpad-handler)(?: |$)/;
const octal = (text) => text.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));

function linuxProcess(base, pid, ownSpace) {
  let hidden = false;
  const look = (read) => {
    try { return read(); } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) hidden = true;
      return "";
    }
  };
  const read = (name) => look(() => fs.readFileSync(base + "/" + name, "utf8"));
  const link = (name) => look(() => fs.readlinkSync(base + "/" + name)).replace(/ \(deleted\)$/, "");
  const status = read("status");
  // A denied status read says nothing about whether the process has ended.
  if (hidden) return { pid, args: [], exe: "", cwd: "", files: new Set(), mine: true, unclear: "unknown" };
  // Without memory it runs nothing: a part of the kernel, or it has ended.
  if (!/^VmSize:/m.test(status) && !/^Threads:\s+(?:[2-9]|\d\d)/m.test(status)) return null;
  const mine = Number(/^Uid:\s+(\d+)/m.exec(status)[1]) === process.getuid();
  const args = read("cmdline").split("\0").filter(Boolean);
  const exe = link("exe");
  const cwd = link("cwd");
  // A browser maps thousands of regions of a few files.
  const files = new Set([exe, cwd, ...(read("maps").match(/\/.*$/gm) ?? [])]);
  for (const fd of look(() => fs.readdirSync(base + "/fd")) || []) files.add(link("fd/" + fd));
  // In a box with mounts of its own a folder can have another name. The mounts still tell the real one.
  if (mine && link("ns/mnt") !== ownSpace) files.add(octal(read("mountinfo")));
  const name = /^Name:\s+(.*)$/m.exec(status)[1];
  return { pid, args, exe, cwd, files, mine, unclear: hidden && mine && !SESSION.test(name) && !BROWSER_PART.test(args.join(" ")) ? name : null };
}
function linuxProcesses(proc) {
  const ownSpace = fs.readlinkSync("/proc/self/ns/mnt");
  return fs.readdirSync(proc).filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    const entry = linuxProcess(proc + "/" + pid, Number(pid), ownSpace);
    return entry === null ? [] : [entry];
  });
}

function darwinProcesses() {
  const run = (file, args) => childProcess.execFileSync(file, args, { encoding: "utf8", timeout: 60000, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const own = process.getuid();
  const byPid = new Map();
  const add = (pid, entry) => byPid.set(pid, { pid: Number(pid), args: [], exe: "", cwd: "", files: new Set(), mine: true, unclear: null, ...entry });
  for (const line of run("/bin/ps", ["-axww", "-o", "pid=,uid=,stat=,command="]).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null || match[3].includes("Z")) continue;
    // It cannot be told where an argument ends, so the whole line is one, too.
    add(match[1], { args: [...match[4].split(/\s+/), match[4]], mine: Number(match[2]) === own });
  }
  let current;
  let type = "";
  for (const line of run("/usr/sbin/lsof", ["-nP", "-w", "-a", "-u", String(own), "-F", "pfn"]).split("\n")) {
    if (line[0] === "p") {
      // One that started since the first list was made.
      if (!byPid.has(line.slice(1))) add(line.slice(1), {});
      current = byPid.get(line.slice(1));
    } else if (line[0] === "f") type = line.slice(1);
    else if (line[0] === "n" && current !== undefined) {
      const name = line.slice(1);
      if (type === "txt" && current.exe === "") current.exe = name;
      if (type === "cwd") current.cwd = name;
      current.files.add(name);
    }
  }
  let live;
  for (const [pid, entry] of byPid) {
    if (!entry.mine || (entry.cwd !== "" && entry.exe !== "")) continue;
    // A different short-lived command can exit between ps and lsof on every pass.
    // Keep its path evidence, but only an unreadable process still alive blocks all folders.
    live ??= new Set(run("/bin/ps", ["-ax", "-o", "pid="]).trim().split(/\s+/));
    if (live.has(String(process.pid)) && !live.has(pid)) continue;
    entry.unclear = path.basename(entry.args[0] ?? "?");
  }
  return [...byPid.values()];
}

/**
 * A folder mounted inside another is on the same disk as far as its device number says, so the walk
 * would empty the real one. macOS has no such mounts.
 */
function mountPoints() {
  if (process.platform !== "linux") return [];
  return fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(Boolean).map((line) => octal(line.split(" ")[4]));
}
const mountedIn = (points, directory) => points.some((point) => point === directory || point.startsWith(directory + "/"));

const isThere = (place) => {
  try { return fs.lstatSync(place, { throwIfNoEntry: false }) !== undefined; } catch (error) { return !MISSING.includes(error.code); }
};
/**
 * Where an absolute path leads, as the kernel follows it: every link when it comes to it, and ".."
 * from where that led. The answer has no link in it. A part that is missing counts as a plain folder,
 * so a link to a folder that was moved still leads to where that was.
 * null: it could not be followed.
 */
function resolved(whole, links = 0) {
  const target = "/" + whole.split("/").filter((name) => name !== "" && name !== ".").join("/");
  try { return fs.realpathSync.native(target); } catch (error) {
    if (!MISSING.includes(error.code) || links > 40) return null;
  }
  const parent = resolved(path.dirname(target), links);
  if (parent === null) return null;
  const name = target.slice(target.lastIndexOf("/") + 1);
  const place = name === ".." ? path.dirname(parent) : path.join(parent, name);
  let link;
  try { link = fs.readlinkSync(place); } catch (error) {
    if (!["EINVAL", ...MISSING].includes(error.code)) return null;
  }
  if (link !== undefined) return resolved(link[0] === "/" ? link : parent + "/" + link, links + 1);
  return place;
}

const HOME = require("node:os").homedir();
/** All that can be a path in the arguments: each of them, what a flag sets, and every word of a line for a shell or of JSON. */
function wordsIn(args) {
  const words = new Set();
  for (const arg of args) {
    const parts = [arg, arg.slice(arg.indexOf("=") + 1), ...arg.split(/[\s'"\`=:;,()|&<>{}\[\]\\]+/)];
    for (const [, single, double] of arg.matchAll(/'([^']*)'|"([^"]*)"/g)) parts.push(single ?? double);
    for (const part of parts) {
      words.add(part.startsWith("~/") ? HOME + part.slice(1) : part);
      // A flag and its folder in one word, as in -I/some/folder, -I../folder and -Ifolder.
      if (part[0] === "-") words.add(part.slice(2)).add((/\.{0,2}\/.*/s.exec(part) ?? [""])[0]);
    }
  }
  words.delete("");
  return words;
}
const followed = new Map();
/** Finds out where the arguments lead: a program can work in a folder that it only names through a link. */
function follow(entry) {
  entry.places = [];
  for (const word of wordsIn(entry.args)) {
    if (word.length > 4096 || (word[0] !== "/" && entry.cwd[0] !== "/")) continue;
    const whole = word[0] === "/" ? word : entry.cwd + "/" + word;
    // Hardly any word without a slash is a path.
    if (!word.includes("/") && !isThere(whole)) continue;
    let place = followed.get(whole);
    if (place === undefined) followed.set(whole, (place = resolved(whole)));
    if (place !== null) entry.places.push([word, place]);
    else if (entry.mine) entry.unclear = path.basename(entry.args[0]);
  }
  return entry;
}

/** Answers for each folder why it has to stay, or null. Whatever cannot be found out is a reason. */
function scan(queries, proc) {
  let processes;
  for (let looks = 0; looks < 12; looks++) {
    // One that is just starting or ending hides for a moment, a large one for a second.
    if (looks > 0) Atomics.wait(rest, 0, 0, 250);
    processes = (process.platform === "darwin" ? darwinProcesses() : process.platform === "linux" ? linuxProcesses(proc) : []).map(follow);
    if (processes.every((entry) => entry.unclear === null)) break;
  }
  // The server itself is always there. An empty list means nothing could be read.
  if (processes.length === 0) throw new Error("No process could be read.");
  const unclear = processes.find((entry) => entry.unclear !== null);
  const mentioned = new Set();
  for (const { args, files, places } of processes)
    for (const text of [...args, ...files, ...places.map(([, place]) => place)]) mentioned.add(text);
  const all = fold([...mentioned].join("\0"));
  const points = mountPoints();
  return queries.map(({ directories }) => {
    if (directories.some((directory) => mountedIn(points, directory))) return "another folder is mounted in it";
    if (directories.some((directory) => all.includes(fold(path.basename(directory))))) return "a running process uses it";
    if (unclear !== undefined) return "a running process cannot be looked into (" + unclear.unclear + ")";
    return null;
  });
}

const rest = new Int32Array(new SharedArrayBuffer(4));
let burst = Date.now();
function pace() {
  if (Date.now() - burst < 40) return;
  Atomics.wait(rest, 0, 0, 60);
  burst = Date.now();
}

/**
 * Check each entry as we go because a program can replace a folder with a link.
 * A locked file should not keep unrelated files from being removed.
 */
function walkOwn({ target, dev, ino, remove, before }) {
  // There a folder is reached through its open handle, whatever happens to its name.
  const byHandle = process.platform === "linux";
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let failure;
  const check = (fine) => { if (!fine) throw new Error("The folder changed during cleanup."); };
  const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
  const inPlace = (place) => byHandle || fs.realpathSync.native(place) === place;
  const open = (place, info) => {
    try { return fs.openSync(place, flags); } catch (error) {
      if (error.code !== "EACCES" || (info.mode & 0o400) !== 0) throw error;
    }
    // Its owner may not even read it, as tests of such a folder leave it.
    check(inPlace(path.dirname(place)) && same(fs.lstatSync(place), info));
    fs.chmodSync(place, (info.mode & 0o7777) | 0o700);
    return fs.openSync(place, flags);
  };
  const visit = (place, info, folderChanged) => {
    pace();
    if (info.uid !== process.getuid() || (!byHandle && info.dev !== dev)) throw new Error("Another owner or disk inside this folder.");
    if (!info.isDirectory()) {
      if (!remove) return;
      // Deleting one name of a file changes its other names too. That it is new here shows in the folder.
      if (before !== undefined && (info.mtimeMs >= before || (folderChanged && info.ctimeMs >= before))) throw new Error("A file changed during removal.");
      check(inPlace(path.dirname(place)));
      fs.unlinkSync(place);
      return;
    }
    const handle = open(place, info);
    try {
      const opened = fs.fstatSync(handle);
      check(same(opened, info) && inPlace(place));
      if ((opened.mode & 0o700) !== 0o700) fs.fchmodSync(handle, (opened.mode & 0o7777) | 0o700);
      const parent = byHandle ? "/proc/self/fd/" + handle : place;
      for (const name of fs.readdirSync(parent)) {
        const child = parent + "/" + name;
        try { visit(child, fs.lstatSync(child), info.ctimeMs >= before); } catch (error) {
          if (error.code !== "ENOENT") failure ??= error;
        }
      }
    } finally {
      fs.closeSync(handle);
    }
    if (!remove) return;
    check(same(fs.lstatSync(place), info));
    try { fs.rmdirSync(place); } catch (error) { throw failure ?? error; }
  };
  const root = fs.lstatSync(target);
  check(root.dev === dev && root.ino === ino);
  // If the folder itself is a mount, every file below it would pass the device check.
  if (process.platform === "darwin" && fs.statSync(path.dirname(target)).dev !== dev)
    throw new Error("A disk is mounted at this folder.");
  visit(target, root, root.ctimeMs >= before);
  if (failure) throw failure;
}

/** The first change found after \`since\`, or null. What nobody can look into counts by its own date. */
function changedSince(target, since) {
  const visit = (place) => {
    pace();
    const info = fs.lstatSync(place, { throwIfNoEntry: false });
    if (info === undefined) return null;
    if (info.mtimeMs > since) return info.mtimeMs;
    if (!info.isDirectory()) return null;
    let names;
    try { names = fs.readdirSync(place); } catch (error) {
      if (!["EACCES", "ENOENT"].includes(error.code)) throw error;
      return null;
    }
    for (const name of names) {
      const found = visit(place + "/" + name);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(target);
}

const operations = {
  scan: () => scan(workerData.queries, workerData.proc),
  own: () => walkOwn(workerData),
  changed: () => changedSince(workerData.target, workerData.since),
};
parentPort.postMessage(operations[workerData.operation]());
`;

const run = <A>(operation: "scan" | "own" | "changed", data: Record<string, unknown>) =>
  Effect.callback<A, CheckoutUseError>((resume) => {
    const worker = new NodeWorkerThreads.Worker(source, {
      eval: true,
      workerData: { operation, ...data },
    });
    let answer: { readonly value: A } | undefined;
    const failed = (cause: unknown) =>
      resume(Effect.fail(new CheckoutUseError({ operation, cause })));
    worker.once("message", (value: A) => {
      answer = { value };
    });
    worker.once("error", failed);
    worker.once("exit", (code) =>
      answer === undefined
        ? failed(new Error(`The retention worker stopped with code ${code}.`))
        : resume(Effect.succeed(answer.value)),
    );
    // Not awaited: a thread stuck on a hung network folder cannot be stopped.
    return Effect.sync(() => void worker.terminate());
  });

/**
 * One look at the running processes answers for every folder why it has to stay, or null when nothing
 * uses it. Fails rather than guessing. `proc` is only ever another folder in tests.
 */
export const scanFolderUse = (queries: ReadonlyArray<FolderQuery>, proc = "/proc") =>
  queries.length === 0
    ? Effect.succeed<ReadonlyArray<string | null>>([])
    : run<ReadonlyArray<string | null>>("scan", { queries, proc }).pipe(
        // A hung network folder must not hold the pass for good.
        Effect.timeoutOrElse({
          duration: Duration.minutes(2),
          orElse: () =>
            Effect.fail(
              new CheckoutUseError({
                operation: "scan",
                cause: new Error("It took over two minutes."),
              }),
            ),
        }),
      );

export interface OwnFolderWalk {
  /** An absolute path without a link in it. */
  readonly target: string;
  /** What was found there when it was decided on. Anything else there by now stays. */
  readonly dev: number;
  readonly ino: number;
  /** False only lets the owner into every folder. */
  readonly remove: boolean;
  /** Files that came or changed from this moment on stay. */
  readonly before?: number;
}

/**
 * Empties and deletes a folder agents wrote in. One step after the other from the server's own thread
 * took 40 ms a file while many agents worked.
 */
export const walkOwnFolder = (walk: OwnFolderWalk) => run<void>("own", { ...walk });

/** The date of a change in `target` after `since`, or null when nothing in it is newer. */
export const changedSince = (target: string, since: number) =>
  run<number | null>("changed", { target, since });
