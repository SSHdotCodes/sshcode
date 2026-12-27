// @effect-diagnostics nodeBuiltinImport:off -- Shared with the service launcher, which runs on Node's own modules alone.
import * as NodeFSP from "node:fs/promises";

/** File in the logs dir that receives the service's stdout and stderr. `sshcode triage` points agents at it. */
export const BOOT_SERVICE_LOG_FILE = "boot-service.log";

const TRIM_ABOVE_BYTES = 50 * 1024 ** 2;
const KEEP_BYTES = 10 * 1024 ** 2;

/**
 * Keeps the newest lines of a service log that grew too large. systemd and launchd hold the file
 * open and append to it, so it is shortened where it is: a renamed file would keep growing.
 */
export async function trimServiceLog(
  logPath: string,
  limits: { readonly above: number; readonly keep: number } = {
    above: TRIM_ABOVE_BYTES,
    keep: KEEP_BYTES,
  },
): Promise<boolean> {
  // A launchd or systemd service without a log of its own has nothing to shorten.
  const info = await NodeFSP.lstat(logPath).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size <= limits.above) return false;
  const file = await NodeFSP.open(logPath, "r+");
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(limits.keep, size));
    const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
    const lineStart = tail.indexOf(0x0a) + 1;
    const kept = tail.subarray(lineStart, bytesRead);
    await file.write(kept, 0, kept.length, 0);
    await file.truncate(kept.length);
    return true;
  } finally {
    await file.close();
  }
}
