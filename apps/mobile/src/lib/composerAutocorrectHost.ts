import Storage from "expo-sqlite/kv-store";

import { createAutocorrectHostClient } from "./autocorrectHostClient";

/** Words the user undid a fix for on this device; the Mac keeps its own under the same name. */
const LEARNED_STORAGE_KEY = "sshcode:autocorrect-learned:v1";

function readLearnedWords(): string[] {
  try {
    const parsed: unknown = JSON.parse(Storage.getItemSync(LEARNED_STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((word): word is string => typeof word === "string")
      : [];
  } catch {
    return [];
  }
}

/** The one corrector every phone composer shares, answered by the hidden host page. */
export const composerAutocorrectHost = createAutocorrectHostClient({
  readLearnedWords,
  writeLearnedWords: (words) => {
    try {
      Storage.setItemSync(LEARNED_STORAGE_KEY, JSON.stringify(words));
    } catch {
      // A blocked store only means the word is forgotten after a relaunch.
    }
  },
});
