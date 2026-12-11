import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

const GIB = 1024 ** 3;

/**
 * Linux memory pressure thresholds.
 * A brief PSI stall while plenty of file cache is reclaimable (such as loading a model)
 * is NOT real memory pressure.
 */
export const LINUX_PSI_FULL_AVG10_THRESHOLD = 8.0;
export const LINUX_HOST_MIN_BYTES = 12 * GIB;
export const LINUX_BOX_MIN_BYTES = 4 * GIB;

/** macOS `kern.memorystatus_vm_pressure_level`: 1 = normal, 2 = warn, 4 = critical. */
export const DARWIN_PRESSURE_LEVEL_WARN = 2;
export const DARWIN_PRESSURE_LEVEL_CRITICAL = 4;

export interface MemoryPressureReading {
  readonly reason: string;
}

function parseIntegerFields(text: string): ReadonlyMap<string, number> {
  const values = new Map<string, number>();
  for (const line of text.split("\n")) {
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const key = line.slice(0, space);
    const raw = line.slice(space + 1).trim();
    if (/^\d+$/.test(raw)) {
      values.set(key, Number(raw));
    }
  }
  return values;
}

export function parseLinuxPsiFullAvg10(psiText: string): number | null {
  for (const line of psiText.split("\n")) {
    if (!line.startsWith("full")) continue;
    const match = /\bavg10=([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (match === null) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

/** Free pages plus file cache on the whole computer (`/proc/vmstat`), in bytes. */
export function parseLinuxHostRoomBytes(vmstatText: string, pageSize: number): number | null {
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const fields = parseIntegerFields(vmstatText);
  const freePages = fields.get("nr_free_pages");
  if (freePages === undefined) return null;
  const pages =
    freePages + (fields.get("nr_inactive_file") ?? 0) + (fields.get("nr_active_file") ?? 0);
  return pages * pageSize;
}

/** Room under the cgroup box memory limit, counting reclaimable file cache as room. */
export function parseLinuxBoxRoomBytes(
  limitText: string,
  currentText: string,
  statText: string,
): number | null {
  const trimmedLimit = limitText.trim();
  const trimmedCurrent = currentText.trim();
  if (!/^\d+$/.test(trimmedLimit) || !/^\d+$/.test(trimmedCurrent)) return null;
  const limit = Number(trimmedLimit);
  const current = Number(trimmedCurrent);
  if (!Number.isFinite(limit) || !Number.isFinite(current)) return null;
  const stat = parseIntegerFields(statText);
  return limit - current + (stat.get("inactive_file") ?? 0) + (stat.get("active_file") ?? 0);
}

/**
 * Evaluates Linux memory pressure using both stalls and remaining capacity.
 * PSI `full avg10 >= 8.0` AND (`hostRoomBytes < 12 GiB` OR `boxRoomBytes < 4 GiB`).
 * Fails closed (`null`) if memory figures are unreadable.
 */
export function evaluateLinuxMemoryPressure(input: {
  readonly psiFullAvg10: number | null;
  readonly hostRoomBytes: number | null;
  readonly boxRoomBytes: number | null;
}): MemoryPressureReading | null {
  if (input.psiFullAvg10 === null || input.psiFullAvg10 < LINUX_PSI_FULL_AVG10_THRESHOLD) {
    return null;
  }
  if (input.hostRoomBytes !== null && input.hostRoomBytes < LINUX_HOST_MIN_BYTES) {
    return {
      reason: `memory stall ${input.psiFullAvg10.toFixed(1)}%, computer has ${(input.hostRoomBytes / GIB).toFixed(1)} GiB free or cache`,
    };
  }
  if (input.boxRoomBytes !== null && input.boxRoomBytes < LINUX_BOX_MIN_BYTES) {
    return {
      reason: `memory stall ${input.psiFullAvg10.toFixed(1)}%, box has ${(input.boxRoomBytes / GIB).toFixed(1)} GiB left under its limit`,
    };
  }
  return null;
}

export function parseDarwinMemoryPressureLevel(sysctlStdout: string): number | null {
  const trimmed = sysctlStdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const level = Number(trimmed);
  return Number.isSafeInteger(level) ? level : null;
}

export function evaluateDarwinMemoryPressure(level: number | null): MemoryPressureReading | null {
  if (level === null || level < DARWIN_PRESSURE_LEVEL_WARN) return null;
  return {
    reason: `macOS memory pressure level ${level} (${level >= DARWIN_PRESSURE_LEVEL_CRITICAL ? "critical" : "warn"})`,
  };
}

/**
 * Creates a host memory-pressure reader. Returns `null` whenever memory is healthy
 * or figures cannot be read (fail closed so normal idle timeouts remain unchanged).
 */
export const makeMemoryPressureReader = (input: {
  readonly platform: NodeJS.Platform;
  readonly fileSystem: FileSystem.FileSystem;
  readonly spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>;
}): Effect.Effect<Effect.Effect<MemoryPressureReading | null>> =>
  Effect.gen(function* () {
    const { platform, fileSystem, spawner } = input;
    if (platform === "linux") {
      const readPageSize = yield* Effect.cached(
        Option.isNone(spawner)
          ? Effect.succeed(4096)
          : spawner.value
              .string(
                ChildProcess.make("getconf", ["PAGESIZE"], { stdin: "ignore", stderr: "ignore" }),
              )
              .pipe(
                Effect.timeout("1 second"),
                Effect.map((stdout) => {
                  const parsed = Number(stdout.trim());
                  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 4096;
                }),
                Effect.orElseSucceed(() => 4096),
              ),
      );
      const readFile = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
      return Effect.gen(function* () {
        // Cheap short-circuit: a healthy host has PSI avg10 < 8%, avoiding vmstat/cgroup reads.
        const psiFullAvg10 = parseLinuxPsiFullAvg10(yield* readFile("/proc/pressure/memory"));
        if (psiFullAvg10 === null || psiFullAvg10 < LINUX_PSI_FULL_AVG10_THRESHOLD) {
          return null;
        }
        const [pageSize, vmstat, limitText, currentText, statText] = yield* Effect.all([
          readPageSize,
          readFile("/proc/vmstat"),
          readFile("/sys/fs/cgroup/memory.max"),
          readFile("/sys/fs/cgroup/memory.current"),
          readFile("/sys/fs/cgroup/memory.stat"),
        ]);
        return evaluateLinuxMemoryPressure({
          psiFullAvg10,
          hostRoomBytes: parseLinuxHostRoomBytes(vmstat, pageSize),
          boxRoomBytes: parseLinuxBoxRoomBytes(limitText, currentText, statText),
        });
      });
    }

    if (platform === "darwin" && Option.isSome(spawner)) {
      return spawner.value
        .string(
          ChildProcess.make("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
            stdin: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.timeout("2 seconds"),
          Effect.map((stdout) =>
            evaluateDarwinMemoryPressure(parseDarwinMemoryPressureLevel(stdout)),
          ),
          Effect.orElseSucceed(() => null),
        );
    }

    return Effect.succeed<MemoryPressureReading | null>(null);
  });
