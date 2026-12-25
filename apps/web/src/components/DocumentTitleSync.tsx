import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";

import { APP_BASE_NAME, APP_DISPLAY_NAME, APP_STAGE_LABEL } from "../branding";
import { resolveServerBackedAppDisplayName } from "../branding.logic";
import { primaryServerConfigAtom } from "../state/server";

/**
 * Syncs `document.title` to the server's release channel. Only subscribes to
 * `primaryServerConfigAtom` once authenticated so `/pair` does not start the
 * primary WebSocket before sign-in.
 */
export function DocumentTitleSync({
  readPrimaryServerConfig,
}: {
  readonly readPrimaryServerConfig: boolean;
}) {
  return readPrimaryServerConfig ? <PrimaryDocumentTitleSync /> : <StaticDocumentTitleSync />;
}

function StaticDocumentTitleSync() {
  const title = resolveServerBackedAppDisplayName({
    baseName: APP_BASE_NAME,
    fallbackDisplayName: APP_DISPLAY_NAME,
    fallbackStageLabel: APP_STAGE_LABEL,
    primaryServerVersion: null,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  return null;
}

function PrimaryDocumentTitleSync() {
  const primaryServerVersion =
    useAtomValue(primaryServerConfigAtom)?.environment.serverVersion ?? null;
  const title = resolveServerBackedAppDisplayName({
    baseName: APP_BASE_NAME,
    fallbackDisplayName: APP_DISPLAY_NAME,
    fallbackStageLabel: APP_STAGE_LABEL,
    primaryServerVersion,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  return null;
}
