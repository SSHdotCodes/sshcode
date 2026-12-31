import * as Schema from "effect/Schema";
import { useState } from "react";

import { getLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";

function storageKey(environmentId: string, absolutePath: string) {
  return `t3code:workspace-html-scripts:${JSON.stringify([environmentId, absolutePath])}`;
}

export function readWorkspaceHtmlScripts(environmentId: string, absolutePath: string) {
  try {
    return getLocalStorageItem(storageKey(environmentId, absolutePath), Schema.Boolean) === true;
  } catch {
    return false;
  }
}

export function useWorkspaceHtmlScripts(environmentId: string, absolutePath: string) {
  return useLocalStorage(storageKey(environmentId, absolutePath), false, Schema.Boolean);
}

/**
 * The same choice for an attachment, whose bytes never change. A draft's file has no id until it
 * is uploaded, so its answer lasts as long as the file is open.
 */
export function useAttachmentHtmlScripts(
  asset: { readonly environmentId: string; readonly attachmentId: string } | undefined,
  file: Blob | null,
) {
  const [remembered, setRemembered] = useWorkspaceHtmlScripts(
    asset?.environmentId ?? "",
    `attachment:${asset?.attachmentId ?? ""}`,
  );
  const [allowedFile, setAllowedFile] = useState<Blob | null>(null);
  if (asset !== undefined) return [remembered, setRemembered] as const;
  return [
    file !== null && allowedFile === file,
    (allowed: boolean) => setAllowedFile(allowed ? file : null),
  ] as const;
}

export function WorkspaceHtmlScriptsBar(props: {
  readonly allowed: boolean;
  readonly onChange: (allowed: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
      <span>
        {props.allowed ? "Scripts are on for this file" : "Scripts are off for this file"}
      </span>
      <button type="button" className="underline" onClick={() => props.onChange(!props.allowed)}>
        {props.allowed ? "Turn scripts off" : "Run"}
      </button>
    </div>
  );
}
