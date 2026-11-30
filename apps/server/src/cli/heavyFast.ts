// @effect-diagnostics nodeBuiltinImport:off -- small early-entry implementation of `t3 heavy`.
import * as Effect from "effect/Effect";

import { runHeavyCommand, setHeavyCommandExitCode } from "../heavy/queue.ts";

/** Parses only the flags `heavy` owns; everything after `--` is the command verbatim. */
export async function runHeavyFastCli(argv: ReadonlyArray<string>): Promise<void> {
  const usage = "Usage: t3 heavy [--remote] -- <command>\n";
  let remote = false;
  let stage2 = false;
  let baseDir: string | undefined;
  let index = 0;
  while (index < argv.length && argv[index] !== "--") {
    const arg = argv[index]!;
    if (arg === "--help") {
      process.stdout.write(usage);
      return;
    }
    if (arg === "--remote") remote = true;
    else if (arg === "--stage2") stage2 = true;
    else if (arg === "--base-dir") {
      index += 1;
      baseDir = argv[index];
    } else {
      process.stderr.write(usage);
      process.exitCode = 64;
      return;
    }
    index += 1;
  }
  const command = argv.slice(index + 1);
  if (index >= argv.length || command.length === 0) {
    process.stderr.write(usage);
    process.exitCode = 64;
    return;
  }
  try {
    const result = await Effect.runPromise(
      runHeavyCommand({ command, remote, stage2, baseDir, environment: { ...process.env } }),
    );
    setHeavyCommandExitCode(result.exitCode);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`t3 heavy: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
