import { restartJobsEnabled } from "@t3tools/provider-core/server/instanceEnvironment";
import { type AgentCommand, AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { MonitorService } from "../monitors/MonitorService.ts";
import { PlannedRestart } from "./PlannedRestart.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { readRunningCommands, type RunningCommand } from "./RunningCommands.ts";

/** A shorter command is quickly run again. */
const KEEP_AFTER_MS = 60_000;

/** How long an announced restart may take to stop this server. */
const PLANNED_FOR_MS = 60_000;

interface KeptCommand {
  readonly command: RunningCommand;
  readonly process: AgentCommand;
  readonly unit: string;
  readonly instanceId: string;
}

/** Ignore the wrapper's shell quotes, but keep paths, signs and decimal points distinct. */
const words = (text: string) =>
  text
    .replaceAll(/\\?["']/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();

/**
 * The commands a planned restart leaves running, by `RunningCommand.id`. Each one matches exactly
 * one process: a guess could stop the wrong one, or call a finished one running.
 */
export const findKeptCommands = Effect.fn("findKeptCommands")(function* (
  commands: ReadonlyArray<RunningCommand>,
  onUnit?: (matches: ReadonlyArray<KeptCommand>) => Effect.Effect<void>,
) {
  const kept = new Map<string, KeptCommand>();
  const now = yield* Clock.currentTimeMillis;
  const age = ({ startedAt }: RunningCommand) =>
    startedAt === undefined ? undefined : now - startedAt;
  const long = commands.filter(
    (command) => command.fullAccess && (age(command) ?? KEEP_AFTER_MS) >= KEEP_AFTER_MS,
  );
  const { ownOutput } = yield* AgentScope;
  const { scopedAgents } = yield* ProviderSessionManagerV2;
  if (
    long.length === 0 ||
    !ownOutput ||
    !scopedAgents ||
    !restartJobsEnabled(yield* HostProcess.Environment, yield* HostProcess.Platform)
  )
    return kept;
  // A systemd query may itself take five seconds. Don't spend the entire handoff
  // waiting for one scope, or start a systemctl process for every chat at once.
  yield* Effect.forEach(
    yield* scopedAgents,
    ({ unit, driver, instanceId, threadIds, keepsShellCommands }) =>
      Effect.gen(function* () {
        const own = long.filter(({ threadId }) => threadIds.has(threadId));
        // What an agent leaves running ends with one chat. A program of two can't say whose it is.
        if (new Set(own.map(({ threadId }) => threadId)).size !== 1) return;
        // Only Kimi has been verified among the many programs using the ACP registry.
        if (driver !== "claudeAgent" && !keepsShellCommands) return;
        const found: KeptCommand[] = [];
        let processes = (yield* ownOutput(unit)).filter(({ ranMs }) => ranMs >= KEEP_AFTER_MS);
        const takeUnique = (
          matches: (command: RunningCommand, process: AgentCommand) => boolean,
        ) => {
          const claims: KeptCommand[] = [];
          for (const command of own) {
            const [process, another] = processes.filter((candidate) => matches(command, candidate));
            if (process && !another) claims.push({ command, process, unit, instanceId });
          }
          // Two identical calls with just one surviving process are also ambiguous.
          const byProcess = Map.groupBy(claims, (claim) => claim.process);
          for (const [claim, another] of byProcess.values()) {
            if (!claim || another || kept.has(claim.command.id)) continue;
            kept.set(claim.command.id, claim);
            found.push(claim);
          }
          processes = processes.filter((candidate) => !byProcess.has(candidate));
        };
        // A background command's file carries its name. One the agent waits for has no name yet.
        takeUnique(({ taskId }, { output }) => !!taskId && output.endsWith(`/${taskId}.output`));
        takeUnique((command, { commandLine, ranMs }) => {
          const started = age(command);
          if (command.taskId || started === undefined || ranMs > started + 5_000) return false;
          const text = words(command.input);
          return /[\p{L}\p{N}]/u.test(text) && ` ${words(commandLine)} `.includes(` ${text} `);
        });
        if (found.length && onUnit) yield* onUnit(found);
      }),
    { concurrency: 3, discard: true },
  );
  return kept;
});

const firstLine = (text: string) => text.trim().split("\n", 1)[0]!;

/**
 * Runs right before this server ends its agents. In a planned restart their long commands go on
 * as durable jobs of their chats, which the next server follows. When anything fails, they end
 * with their agent.
 */
export const keepLongCommands = Effect.gen(function* () {
  const { announcedAt } = yield* PlannedRestart;
  const now = yield* Clock.currentTimeMillis;
  if (announcedAt === undefined || now - announcedAt > PLANNED_FOR_MS) return;
  const { leave, endLeft, endLeaving } = yield* AgentScope;
  const { adopt } = yield* MonitorService;
  if (!leave || !adopt) return;
  const keepUnit = Effect.fnUntraced(function* (kept: ReadonlyArray<KeptCommand>) {
    const { instanceId, command, unit } = kept[0]!;
    const { threadId } = command;
    const jobOf = ({ command, process }: KeptCommand) => ({
      description: (firstLine(command.title ?? "") || firstLine(command.input) || "Command").slice(
        0,
        200,
      ),
      cwd: process.cwd,
      startedAt: command.startedAt ?? now - process.ranMs,
      pid: process.pid,
      startTime: process.startTime,
      output: process.output,
      adoptedFrom: [command.id, ...(command.taskId ? [command.taskId] : [])],
    });
    const record = (commands: ReadonlyArray<KeptCommand>) =>
      leave({
        unit,
        threadId,
        instanceId,
        programs: commands.map(({ process }) => process),
        adopting: commands.map(jobOf),
      });
    // Recorded before it is a job: a job without its record would be stopped at the next start.
    if (!(yield* record(kept))) return;
    const jobs: KeptCommand[] = [];
    yield* Effect.forEach(
      kept,
      (one) =>
        adopt({ threadId, command: one.command.input, ...jobOf(one) }).pipe(
          Effect.tap(() => Effect.sync(() => jobs.push(one))),
          Effect.catch((error) =>
            Effect.logWarning("Could not keep an agent's command through the restart", { error }),
          ),
        ),
      { discard: true },
    ).pipe(
      // A command that is no job is called stopped, and its agent may start it again. So it has to
      // stop, also when the time for this ran out.
      Effect.ensuring(
        Effect.gen(function* () {
          if (jobs.length === kept.length) return;
          if (jobs.length === 0) yield* endLeft?.({ threadId, unit }) ?? Effect.void;
          // A failed second save must not stop the commands the journal already owns.
          else if (!(yield* record(jobs)))
            yield* (
              endLeaving?.(
                unit,
                jobs.map(({ process }) => process),
              ) ?? Effect.void
            );
        }),
      ),
    );
  });
  yield* findKeptCommands(yield* readRunningCommands, keepUnit);
}).pipe(
  Effect.timeoutOption("4 seconds"),
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not look for commands to keep through the restart", { cause }),
  ),
  Effect.asVoid,
  Effect.withSpan("keepLongCommands"),
);
