// @effect-diagnostics nodeBuiltinImport:off - one tiny synchronous look at a link.
import * as NodeFS from "node:fs";

const readZoneLink = () => {
  try {
    return NodeFS.readlinkSync("/etc/localtime");
  } catch {
    return null;
  }
};

let seenLink = readZoneLink();

/**
 * Node reads the computer's time zone once and keeps it, also after the computer travelled.
 * Call this before local times are worked out: it makes Node read a changed zone again.
 */
export function followSystemTimeZone(): void {
  const link = readZoneLink();
  if (link === seenLink) return;
  seenLink = link;
  // A zone given to the server on purpose stays.
  if (link === null || process.env.TZ !== undefined) return;
  // Node looks the zone up again whenever TZ is written.
  process.env.TZ = "UTC";
  delete process.env.TZ;
}
