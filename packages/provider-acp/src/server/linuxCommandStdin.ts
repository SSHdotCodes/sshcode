// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { AcpPosixProcessIdentity } from "./AcpSessionRuntime.ts";

interface ProcReader {
  readonly read: (path: string) => string;
  readonly link: (path: string) => string;
  readonly isFifo: (path: string) => boolean;
}

const linuxProc: ProcReader = {
  read: (path) => NodeFS.readFileSync(path, "utf8"),
  link: (path) => NodeFS.readlinkSync(path),
  isFifo: (path) => NodeFS.statSync(path).isFIFO(),
};

type CommandSignal = "SIGINT" | "SIGTERM";
type ProcessIdentity = Pick<AcpPosixProcessIdentity, "pid" | "startTime">;
type StdinEvidence = {
  readonly target: string;
  readonly cpu: ReadonlyArray<string>;
};

export interface LinuxCommandStdinWait {
  readonly pid: number;
  readonly key: string;
  readonly lineage: ReadonlyArray<ProcessIdentity>;
  readonly evidence: StdinEvidence;
}

export interface LinuxCommandStdin {
  readonly sample: (command: string) => LinuxCommandStdinWait | undefined;
  readonly signal: (command: string, wait: LinuxCommandStdinWait, signal: CommandSignal) => boolean;
}

export function linuxProcStatFields(stat: string): ReadonlyArray<string> {
  const commEnd = stat.lastIndexOf(")");
  return commEnd < 0
    ? []
    : stat
        .slice(commEnd + 2)
        .trim()
        .split(/\s+/);
}

const shellName = /^(?:ba|da|z|k|a)?sh$/u;
const literalCommand = /^[a-zA-Z0-9_./:@%+=,-]+(?:[\t ]+[a-zA-Z0-9_./:@%+=,-]+)*$/u;
const scriptInterpreter = /^(?:python[\d.]*|node|(?:ba|da|z|k|a)?sh)$/u;

function commandRoot(command: string, argv: ReadonlyArray<string>): "shell" | "direct" | undefined {
  const [executable, ...args] = argv;
  if (!executable) return undefined;
  const name = NodePath.basename(executable);
  // A shell wrapper must carry the exact ACP command. An exec-optimized shell can
  // leave only the literal argv. Do not infer argv for commands with shell expansions.
  if (shellName.test(name)) {
    const flagIndex = args.findIndex((arg) => /^-[ilx]*c$/u.test(arg));
    if (
      flagIndex >= 0 &&
      args
        .slice(0, flagIndex)
        .every((arg) => /^(?:--login|--noprofile|--norc|-[ilx]+)$/u.test(arg)) &&
      args[flagIndex + 1]?.trim() === command
    )
      return "shell";
  }
  if (!literalCommand.test(command)) return undefined;
  const [program, ...expected] = command.split(/[\t ]+/u);
  const argumentMatch = (actual: ReadonlyArray<string>) =>
    actual.length === expected.length && actual.every((arg, index) => arg === expected[index]);
  if ((executable === program || name === program) && argumentMatch(args)) return "direct";
  // The kernel prepends the interpreter for an executable script such as the Modal CLI.
  const [script, ...scriptArgs] = args;
  if (
    script !== undefined &&
    scriptInterpreter.test(name) &&
    !script.startsWith("-") &&
    (script === program || NodePath.basename(script) === program) &&
    argumentMatch(scriptArgs)
  )
    return "direct";
  return undefined;
}

// The server rechecks the syscall as the process's ancestor. The pidfd helper
// may lack ptrace access, so it checks identity, ancestry, CPU and fd instead.
const signalWithPidfd = (wait: LinuxCommandStdinWait, commandSignal: CommandSignal) =>
  NodeChildProcess.spawnSync(
    "/usr/bin/python3",
    [
      "-IS",
      "-c",
      `import json, os, signal, sys
wait = json.load(sys.stdin)
lineage, evidence = wait['lineage'], wait['evidence']
pid = lineage[0]['pid']
fd = os.pidfd_open(pid)
for index, item in enumerate(lineage):
    with open('/proc/%d/stat' % item['pid']) as proc:
        stat = proc.read().rsplit(')', 1)[1].split()
    if stat[19] != item['startTime']:
        sys.exit(1)
    if index + 1 < len(lineage) and int(stat[1]) != lineage[index + 1]['pid']:
        sys.exit(1)
    if index == 0 and (stat[0] != 'S' or stat[11:13] != evidence['cpu']):
        sys.exit(1)
if os.readlink('/proc/%d/fd/0' % pid) != evidence['target']:
    sys.exit(1)
signal.pidfd_send_signal(fd, getattr(signal, sys.argv[1]))`,
      commandSignal,
    ],
    { input: JSON.stringify(wait), stdio: ["pipe", "ignore", "ignore"], timeout: 1_000, env: {} },
  ).status === 0;

export function makeLinuxCommandStdin(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly root: () => ProcessIdentity | undefined;
  /** Live frontier of the session's ownership ledger, with any cgroup constraint applied. */
  readonly owned: () => Iterable<AcpPosixProcessIdentity>;
  readonly proc?: ProcReader;
  readonly sendSignal?: typeof signalWithPidfd;
}): LinuxCommandStdin | undefined {
  const readSyscall = input.arch === "x64" ? "0" : input.arch === "arm64" ? "63" : undefined;
  if (input.platform !== "linux" || readSyscall === undefined) return undefined;
  const proc = input.proc ?? linuxProc;
  const sendSignal = input.sendSignal ?? signalWithPidfd;

  const sample = (line: string): LinuxCommandStdinWait | undefined => {
    const root = input.root();
    const command = line.trim();
    // Shell background operators are ambiguous even when ACP reports a foreground tool.
    if (root === undefined || command.length === 0 || /(?<!&)&(?!&)/u.test(command))
      return undefined;
    const owned = new Map<number, AcpPosixProcessIdentity>();
    for (const process of input.owned()) {
      if (owned.size >= 128) return undefined;
      owned.set(process.pid, process);
    }
    const readStat = (pid: number) => linuxProcStatFields(proc.read(`/proc/${pid}/stat`));
    const lineageFor = (candidate: AcpPosixProcessIdentity) => {
      const lineage: ProcessIdentity[] = [];
      let current: AcpPosixProcessIdentity | undefined = candidate;
      while (current !== undefined && lineage.length < owned.size) {
        const fields = readStat(current.pid);
        if (fields[19] !== current.startTime) return undefined;
        lineage.push({ pid: current.pid, startTime: current.startTime });
        if (current.pid === root.pid) {
          return current.startTime === root.startTime ? lineage : undefined;
        }
        current = owned.get(Number(fields[1]));
      }
      return undefined;
    };

    const matches: Array<{ process: AcpPosixProcessIdentity; shell: boolean }> = [];
    for (const process of owned.values()) {
      if (process.pid === root.pid) continue;
      try {
        if (lineageFor(process) === undefined) continue;
        const argv = proc.read(`/proc/${process.pid}/cmdline`).split("\0");
        if (argv.at(-1) === "") argv.pop();
        const kind = commandRoot(command, argv);
        if (kind !== undefined) {
          matches.push({ process, shell: kind === "shell" });
        }
      } catch {
        // /proc entries can disappear at any time.
      }
    }
    // A shell and its literal child may both match. Use the shell as the command root.
    const roots = matches.filter(
      ({ process }) =>
        !matches.some(({ process: parent, shell }) => shell && parent.pid === process.ppid),
    );
    if (roots.length !== 1) return undefined;
    const match = roots[0]!;
    const candidates = [match.process];
    if (match.shell) {
      for (const process of owned.values()) {
        if (
          process.ppid === match.process.pid &&
          process.pgid === match.process.pgid &&
          process.sid === match.process.sid
        ) {
          candidates.push(process);
        }
      }
    }
    let wait: LinuxCommandStdinWait | undefined;
    for (const candidate of candidates) {
      try {
        const { pid, startTime } = candidate;
        const stat = readStat(pid);
        if (stat[0] !== "S" || stat[19] !== startTime) continue;
        const [syscall, fd] = proc.read(`/proc/${pid}/syscall`).trim().split(/\s+/u);
        if (syscall !== readSyscall || fd === undefined || !/^(?:0x)?0+$/u.test(fd)) continue;
        const stdin = `/proc/${pid}/fd/0`;
        const target = proc.link(stdin);
        const tty = /^\/dev\/(?:pts\/\d+|tty\d*)$/u.test(target);
        if (!tty && !proc.isFifo(stdin)) continue;
        if (tty && Number(stat[5]) > 0 && stat[5] !== stat[2]) continue;
        // Ignore pipes opened inside the command, such as a build worker's input stream.
        if (pid !== match.process.pid && target !== proc.link(`/proc/${match.process.pid}/fd/0`))
          continue;
        const lineage = lineageFor(candidate);
        if (lineage === undefined) continue;
        if (wait !== undefined) return undefined;
        const evidence = { target, cpu: stat.slice(11, 13) };
        wait = { pid, lineage, evidence, key: JSON.stringify([lineage, evidence]) };
      } catch {
        // Access denied or a process exited. Neither is evidence of a blocked read.
      }
    }
    return wait;
  };

  return {
    sample,
    signal: (command, wait, signal) => {
      const current = sample(command);
      return current?.key === wait.key && sendSignal(current, signal);
    },
  };
}
