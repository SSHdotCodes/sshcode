// @effect-diagnostics nodeBuiltinImport:off - read while Vitest loads its config, outside any Effect runtime.
import * as NodeOS from "node:os";

/**
 * Agents share one machine, and Vitest's default of one worker per processor thread
 * fills its memory. Runs from a chat take at most four; `--maxWorkers` still overrides.
 * Spread into `test`: every other run gets no setting and keeps Vitest's default.
 */
export function agentWorkerLimit(
  env: NodeJS.ProcessEnv = process.env,
  threads = NodeOS.availableParallelism(),
): { maxWorkers?: number } {
  return env.T3CODE_THREAD_ID ? { maxWorkers: Math.min(4, Math.max(1, threads - 1)) } : {};
}
