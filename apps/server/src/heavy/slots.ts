// @effect-diagnostics nodeBuiltinImport:off -- the standalone heavy CLI reads the local machine.
import * as NodeOS from "node:os";

export function machineHeavySlots(platform: NodeJS.Platform, cpus: number, totalBytes: number) {
  if (platform !== "linux") return 2;
  return Math.max(1, Math.min(8, Math.floor(Math.min(cpus / 4, totalBytes / (16 * 1024 ** 3)))));
}

export const defaultHeavySlots = machineHeavySlots(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- host default shared by the standalone CLI and server.
  NodeOS.platform(),
  NodeOS.availableParallelism(),
  NodeOS.totalmem(),
);
