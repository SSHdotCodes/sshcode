import type { EncryptedOnlyState } from "@t3tools/contracts";

/** The Mac's switch for one computer, by its name there: Settings › Connections › Your phones. */
export const ENCRYPTED_ONLY_LABEL = "Only allow encrypted connections from away";

// A restart is enough after a save that failed, and a reset forgets every phone.
const LOCKED =
  "This computer can't read its encryption keys, so it refuses connections from away. Restart SSHCode on it. If that doesn't help,";
const REFUSED = "Unencrypted connections through T3's relay are refused.";
const WHERE = "Settings › Connections › Your phones";

/** What the switch says under its name on the Mac, where it is changed. */
export function encryptedOnlyDescription(status: {
  readonly state: EncryptedOnlyState;
  readonly canEnable: boolean;
}): string {
  if (status.state === "locked") return `${LOCKED} use Reset to make new keys.`;
  if (status.state === "on") return `On. Your phone keeps working. ${REFUSED}`;
  return status.canEnable
    ? "Turn on to refuse anyone who reaches this computer through T3's relay without your phone's encryption."
    : "Open this computer on your phone once, then you can turn this on.";
}

/**
 * The same switch on a phone, which can see it and never change it. Only a phone that is connected
 * now keeps working: one the computer refuses reads this too.
 */
export function encryptedOnlyOnPhone(
  state: EncryptedOnlyState,
  connected: boolean,
): {
  readonly value: "On" | "Off";
  readonly description: string;
} {
  if (state === "locked")
    return { value: "On", description: `${LOCKED} on your Mac open ${WHERE} and use Reset.` };
  return state === "on"
    ? {
        value: "On",
        description: `${connected ? "This phone keeps working. " : ""}${REFUSED} Change it on your Mac: ${WHERE}.`,
      }
    : {
        value: "Off",
        description: `Unencrypted connections through T3's relay are accepted too. Turn it on on your Mac: ${WHERE}.`,
      };
}

/**
 * How a phone gets back into a computer with the switch on that doesn't know it (a new phone, or
 * one removed on the Mac). A phone is added over a connection, and the switch refuses exactly
 * that one, so it has to be off meanwhile.
 */
export const ENCRYPTED_ONLY_WAY_BACK = `On your Mac open ${WHERE} and turn off “${ENCRYPTED_ONLY_LABEL}”. Try again here, then add this phone with Show code. After that you can turn it back on.`;
