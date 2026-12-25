import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";

import { saveLinkedFile } from "~/lib/saveLinkedFile";
import { serverEnvironment } from "~/state/server";

/**
 * Saving the file at `absolutePath`, or null where this connection may not: only the owner's own
 * login may, and an older computer doesn't know how.
 */
export function useSaveLinkedFile(threadRef: ScopedThreadRef, absolutePath: string | null) {
  const { environmentId, threadId } = threadRef;
  const allowed = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.saveFiles === true,
  );
  const [saving, setSaving] = useState<string | null>(null);
  if (!allowed || absolutePath === null) return null;
  return {
    saving: saving === absolutePath,
    save: () => {
      setSaving(absolutePath);
      void saveLinkedFile({ environmentId, threadId, absolutePath }).finally(() =>
        setSaving((current) => (current === absolutePath ? null : current)),
      );
    },
  };
}
