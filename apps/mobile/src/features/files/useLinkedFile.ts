import {
  findWorkspaceLinkedFile,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";

const QUIET = { reportFailure: false, reportDefect: false } as const;

/** The path to show: as asked for, until the file turns out to be elsewhere in the project. */
export function useLinkedFile(
  environmentId: EnvironmentId | null,
  cwd: string | null,
  relativePath: string | null,
): string | null {
  const asked = JSON.stringify([environmentId, cwd, relativePath]);
  const [found, setFound] = useState<{ asked: string; path: string } | null>(null);
  useEffect(() => {
    if (
      environmentId === null ||
      cwd === null ||
      relativePath === null ||
      !readEnvironmentScope(environmentId, AuthFilesystemReadScope)
    ) {
      return;
    }
    let current = true;
    void findWorkspaceLinkedFile(relativePath, cwd, {
      isMissing: async (path) => {
        const metadata = await executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.fileMetadata({ environmentId, input: { path } }),
          QUIET,
        );
        return metadata._tag === "Success" && metadata.value === null;
      },
      search: async (query) => {
        const result = await executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.searchEntries({
            environmentId,
            input: { cwd, query, limit: WORKSPACE_BASENAME_LOOKUP_LIMIT, kind: "file" },
          }),
          QUIET,
        );
        return result._tag === "Success" ? result.value.entries : [];
      },
    }).then((path) => {
      if (current && path !== null) setFound({ asked, path });
    });
    return () => {
      current = false;
    };
  }, [asked, cwd, environmentId, relativePath]);
  return found?.asked === asked ? found.path : relativePath;
}
