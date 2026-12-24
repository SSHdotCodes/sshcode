/**
 * Google subscription limits read through the agy CLI's own `/usage` command
 * (`agy -p "/usage" --output-format json`, agy 1.5.18+). It runs no model turn.
 *
 * This is the only source of Google limits: never call Google's internal
 * quota endpoints. Only the groups and buckets of the reply are read; the
 * other top-level fields can carry account details and are dropped unread.
 *
 * @module provider/antigravityCliUsageLimits
 */
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { unavailableGoogleLimits } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * The first agy release whose `/usage --output-format json` reply has been checked against
 * this parser. Print mode answers `/usage` since 1.1.11, but in an unverified shape.
 */
export const AGY_USAGE_MIN_VERSION = [1, 5, 18] as const;
export const AGY_USAGE_ARGS = ["-p", "/usage", "--output-format", "json"] as const;
export const AGY_USAGE_TIMEOUT = "20 seconds";
export const ANTIGRAVITY_USAGE_PROBE_FAILED_MESSAGE = "Antigravity could not report usage limits.";

const MINUTE_MS = 60_000;
/**
 * A good reading is reused this long before agy runs again. These windows move slowly, and
 * each run leaves a log and a state file in agy's home that SSHCode must not delete.
 */
export const AGY_USAGE_FRESH_MS = 15 * MINUTE_MS;
/** An unsupported verdict is rechecked this often; agy updates itself. */
export const AGY_USAGE_UNSUPPORTED_RECHECK_MS = 30 * MINUTE_MS;
/** Waits after consecutive failures. */
export const AGY_USAGE_FAILURE_BACKOFF_MS: ReadonlyArray<number> = [
  MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
];
const MAX_OUTPUT_BYTES = 256 * 1024;
const WEEK_MINS = 7 * 24 * 60;
const FIVE_HOURS_MINS = 5 * 60;
// agy reports 1970-01-01 for a window that has not started.
const EPOCH_PLACEHOLDER_MS = 24 * 60 * 60 * 1000;

const Bucket = Schema.Struct({
  id: Schema.String,
  window: Schema.String,
  remaining_fraction: Schema.Finite,
  reset_time: Schema.optional(Schema.String),
});
const decodeBucket = Schema.decodeUnknownOption(Bucket);
const UsageOutput = Schema.Struct({
  status: Schema.String,
  num_turns: Schema.optional(Schema.Finite),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      data: Schema.Struct({
        groups: Schema.Array(Schema.Struct({ buckets: Schema.Array(Schema.Unknown) })),
      }),
    }),
  ),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

export interface AgyUsageBucket {
  readonly id: string;
  readonly window: string;
  readonly remainingFraction: number;
  /** Absent when agy gave none or its "not started" placeholder. */
  readonly resetsAt?: string;
}

export type AgyUsageRead =
  | { readonly _tag: "Buckets"; readonly buckets: ReadonlyArray<AgyUsageBucket> }
  | { readonly _tag: "SignInRequired" }
  | { readonly _tag: "Unsupported" }
  | { readonly _tag: "Failed" };

const failed: AgyUsageRead = { _tag: "Failed" };
const unsupported: AgyUsageRead = { _tag: "Unsupported" };

function resetTime(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed) || DateTime.toEpochMillis(parsed.value) < EPOCH_PLACEHOLDER_MS) {
    return undefined;
  }
  return DateTime.formatIso(parsed.value);
}

/**
 * Reads the buckets out of `/usage` JSON. A reply that ran a model turn or
 * names another command means this agy does not know `/usage`.
 */
export function parseAgyUsageOutput(stdout: string): AgyUsageRead {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded)) return failed;
  const output = decoded.value;
  if ((output.num_turns ?? 0) > 0) return unsupported;
  if (output.status !== "SUCCESS") return failed;
  if (output.command?.name !== "usage") return unsupported;
  const buckets: AgyUsageBucket[] = [];
  for (const group of output.command.data.groups) {
    for (const raw of group.buckets) {
      const bucket = decodeBucket(raw);
      if (Option.isNone(bucket)) continue;
      const resetsAt = resetTime(bucket.value.reset_time);
      buckets.push({
        id: bucket.value.id,
        window: bucket.value.window,
        remainingFraction: bucket.value.remaining_fraction,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
  }
  return { _tag: "Buckets", buckets };
}

/** `agy --version` prints e.g. `1.5.19`. */
export function agySupportsUsage(versionOutput: string): boolean | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(versionOutput);
  if (match === null) return undefined;
  const version = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index += 1) {
    const difference = version[index]! - AGY_USAGE_MIN_VERSION[index]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

const GROUPS = [
  { prefix: "gemini-", label: "Gemini", models: (slug: string) => slug.startsWith("gemini-") },
  {
    prefix: "3p-",
    label: "Claude & GPT",
    models: (slug: string) => !slug.startsWith("gemini-"),
    // Shown only once the plan has drawn on it.
    onlyWhenUsed: true,
  },
] as const;

function window(
  bucket: AgyUsageBucket,
  groupLabel: string,
  modelIds: ReadonlyArray<string> | undefined,
): ServerProviderUsageWindow | undefined {
  const shape =
    bucket.window === "weekly"
      ? { kind: "weekly" as const, label: "Weekly", windowDurationMins: WEEK_MINS }
      : bucket.window === "5h"
        ? { kind: "session" as const, label: "5-hour", windowDurationMins: FIVE_HOURS_MINS }
        : undefined;
  if (shape === undefined) return undefined;
  const remaining = Math.max(0, Math.min(1, bucket.remainingFraction));
  return {
    id: bucket.id,
    kind: shape.kind,
    label: `${groupLabel} · ${shape.label}`,
    usedPercent: clampPercent((1 - remaining) * 100),
    limited: remaining <= 0,
    windowDurationMins: shape.windowDurationMins,
    ...(bucket.resetsAt === undefined ? {} : { resetsAt: bucket.resetsAt }),
    ...(modelIds === undefined ? {} : { modelIds }),
  };
}

/**
 * Limits for one read. `modelSlugs` are the instance's models, so each window
 * names the models that draw on it; without them windows fall back to naming.
 */
export function agyUsageToLimits(
  read: AgyUsageRead,
  checkedAt: string,
  modelSlugs: ReadonlyArray<string> = [],
): ServerProviderUsageLimits {
  if (read._tag === "Unsupported") return unavailableGoogleLimits(checkedAt);
  if (read._tag === "SignInRequired") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: "Sign in to this Google account in provider settings to see usage limits.",
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  if (read._tag === "Buckets") {
    for (const group of GROUPS) {
      const buckets = read.buckets.filter((bucket) => bucket.id.startsWith(group.prefix));
      const used = buckets.some(
        (bucket) => bucket.remainingFraction < 1 || bucket.resetsAt !== undefined,
      );
      if ("onlyWhenUsed" in group && !used) continue;
      const modelIds = modelSlugs.length > 0 ? modelSlugs.filter(group.models) : undefined;
      for (const bucket of buckets) {
        const next = window(bucket, group.label, modelIds);
        if (next !== undefined) windows.push(next);
      }
    }
  }
  // A plan always reports its Gemini windows; a reply without them is not a reading.
  if (!windows.some((entry) => entry.id.startsWith("gemini-"))) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: ANTIGRAVITY_USAGE_PROBE_FAILED_MESSAGE,
    });
  }
  return makeUsageLimits({ checkedAt, windows });
}

export interface AgyUsageCommand {
  readonly executablePath: string;
  readonly cwd: string;
  /** The instance's chat environment. */
  readonly env: NodeJS.ProcessEnv;
  readonly timeout?: Duration.Input;
}

/**
 * Runs `agy --version`, then `/usage` when that agy has it. stdin is closed,
 * auto-update is off (the CLI only honours the value "true", not "1": checked on 1.5.20), and the
 * timeout kills the process group.
 */
export const runAgyUsageCommand = Effect.fn("runAgyUsageCommand")(function* (
  input: AgyUsageCommand,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = { ...input.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  const run = (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(input.executablePath, [...args], {
            cwd: input.cwd,
            env,
            extendEnv: false,
            shell: false,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "2 seconds",
          }),
        );
        const [stdout, , exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_OUTPUT_BYTES }),
            // Drained so the child cannot block on a full pipe; never read.
            collectUint8StreamText({ stream: child.stderr, maxBytes: 0 }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { stdout: stdout.truncated ? "" : stdout.text, exitCode: Number(exitCode) };
      }),
    );
  return yield* Effect.gen(function* () {
    const version = yield* run(["--version"]);
    const supported = version.exitCode === 0 ? agySupportsUsage(version.stdout) : undefined;
    if (supported === undefined) return failed;
    if (!supported) return unsupported;
    const usage = yield* run(AGY_USAGE_ARGS);
    const parsed = parseAgyUsageOutput(usage.stdout);
    return usage.exitCode === 0 || parsed._tag === "Unsupported" ? parsed : failed;
  }).pipe(
    Effect.timeoutOption(input.timeout ?? AGY_USAGE_TIMEOUT),
    Effect.map(Option.getOrElse(() => failed)),
    Effect.catch(() => Effect.succeed(failed)),
  );
});

interface ProbeState {
  readonly read: AgyUsageRead;
  readonly checkedAt: string;
  readonly nextAt: number;
  readonly failures: number;
}

/**
 * One instance's `/usage` reader: at most one run at a time, a good reading
 * reused for fifteen minutes, growing waits after failures, and no run while
 * the app says background work should wait (the last reading is kept).
 */
export const makeAgyUsageProbe = Effect.fn("makeAgyUsageProbe")(function* (input: {
  readonly read: Effect.Effect<AgyUsageRead>;
  readonly mayRunInBackground: Effect.Effect<boolean>;
}) {
  const semaphore = yield* Semaphore.make(1);
  const state = yield* Ref.make<ProbeState | null>(null);
  const check = (observed?: ProbeState | null) =>
    semaphore.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const last = yield* Ref.get(state);
        // A manual request bypasses the cooldown. A read completed since it
        // arrived already did that work, even if it failed.
        if (
          last !== null &&
          last !== observed &&
          last.read._tag !== "SignInRequired" &&
          (now < last.nextAt || !(yield* input.mayRunInBackground))
        ) {
          return { read: last.read, checkedAt: last.checkedAt };
        }
        const read = yield* input.read.pipe(Effect.catchCause(() => Effect.succeed(failed)));
        const after = yield* Clock.currentTimeMillis;
        const failures = read._tag === "Failed" ? (last?.failures ?? 0) + 1 : 0;
        const wait =
          read._tag === "Buckets"
            ? AGY_USAGE_FRESH_MS
            : read._tag === "Unsupported"
              ? AGY_USAGE_UNSUPPORTED_RECHECK_MS
              : AGY_USAGE_FAILURE_BACKOFF_MS[
                  Math.min(failures, AGY_USAGE_FAILURE_BACKOFF_MS.length) - 1
                ]!;
        const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(after));
        yield* Ref.set(state, { read, checkedAt, nextAt: after + wait, failures });
        return { read, checkedAt };
      }),
    );
  return {
    probe: check(),
    fresh: Ref.get(state).pipe(Effect.flatMap(check)),
    clear: Ref.set(state, null),
  };
});
