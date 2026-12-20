import * as Schema from "effect/Schema";
import { CommandId } from "@t3tools/contracts";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { createPendingSendManager, type PendingSendStorage } from "./pending-send-manager";
import { PendingSendSchema, type PendingSend } from "./pending-send-model";

const decode = Schema.decodeUnknownSync(PendingSendSchema);
// If deleting a delivered or forgotten send fails, atomically replace its
// contents. A fresh app process must never replay the stale payload.
const removed = '{"removed":true}';
async function directory() {
  const { Directory, Paths } = await import("expo-file-system");
  const result = new Directory(Paths.document, "pending-sends");
  result.create({ idempotent: true, intermediates: true });
  return result;
}
async function file(send: PendingSend) {
  const { File } = await import("expo-file-system");
  return new File(await directory(), `${encodeURIComponent(send.id)}.json`);
}
export const pendingSendStorage: PendingSendStorage = {
  load: async () => {
    const { File } = await import("expo-file-system");
    const sends: PendingSend[] = [];
    const errors: unknown[] = [];
    for (const entry of (await directory()).list()) {
      if (!(entry instanceof File) || !entry.name.endsWith(".json")) continue;
      try {
        const contents = await entry.text();
        if (contents === removed) {
          try {
            entry.delete();
          } catch {
            // Only a marker remains. A later load will retry cleanup.
          }
          continue;
        }
        sends.push(decode(JSON.parse(contents)));
      } catch (error) {
        errors.push(error);
      }
    }
    return { sends, errors };
  },
  write: async (send) => writeFileAtomically(await file(send), JSON.stringify(send)),
  remove: async (send) => {
    const stored = await file(send);
    if (!stored.exists) return;
    try {
      stored.delete();
    } catch {
      await writeFileAtomically(stored, removed);
    }
  },
};
export const pendingSends = createPendingSendManager(appAtomRegistry, pendingSendStorage);
export const { acknowledgedSideChatsAtom, acknowledgedUserInputKeysAtom } = pendingSends;
export function pendingSendMetadata() {
  return { id: CommandId.make(`mobile-send:${uuidv4()}`), createdAt: new Date().toISOString() };
}
