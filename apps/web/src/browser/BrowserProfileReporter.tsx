import {
  AuthPreviewOperateScope,
  type BrowserProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { useClientSettings, useClientSettingsHydrated } from "~/hooks/useSettings";
import { useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

const selectProfiles = (settings: { readonly browserProfiles: ReadonlyArray<BrowserProfile> }) =>
  settings.browserProfiles;
const selectDefaultProfileId = (settings: { readonly browserDefaultProfileId: string }) =>
  settings.browserDefaultProfileId;

/**
 * Tells each environment that hosts browser tabs which profiles this client
 * has, so agents can open tabs under them. Profiles live in client settings;
 * the server keeps only the latest report in memory. A reconnect brings a new
 * server config, which sends the report again.
 */
export function BrowserProfileReporter() {
  const hydrated = useClientSettingsHydrated();
  const profiles = useClientSettings(selectProfiles);
  const defaultProfileId = useClientSettings(selectDefaultProfileId);
  const { environments, presentationById } = useEnvironments();
  const serverConfigs = useServerConfigs();
  const operable = useEnvironmentsWithScope(environments, AuthPreviewOperateScope);
  const report = useAtomCommand(previewEnvironment.reportProfiles, { reportFailure: false });
  // Track the last reported payload per connected environment so unrelated
  // serverConfig updates (provider health/limits ticks) do not spam
  // `preview.reportProfiles`, while disconnects/reconnects and profile edits resend.
  const reportedKeyByEnvironmentRef = useRef<Map<EnvironmentId, string>>(new Map());

  useEffect(() => {
    if (!hydrated) return;
    const payloadKey = JSON.stringify({ profiles, defaultProfileId });
    const reported = reportedKeyByEnvironmentRef.current;
    const eligible = new Set<EnvironmentId>();

    for (const [environmentId, config] of serverConfigs) {
      const presentation = presentationById.get(environmentId);
      if (
        !config.environment.capabilities.serverBrowser ||
        !operable.has(environmentId) ||
        presentation?.connection.phase !== "connected"
      ) {
        continue;
      }
      eligible.add(environmentId);
      if (reported.get(environmentId) === payloadKey) {
        continue;
      }
      reported.set(environmentId, payloadKey);
      void report({ environmentId, input: { profiles, defaultProfileId } });
    }

    for (const environmentId of reported.keys()) {
      if (!eligible.has(environmentId)) {
        reported.delete(environmentId);
      }
    }
  }, [defaultProfileId, hydrated, operable, presentationById, profiles, report, serverConfigs]);

  return null;
}
