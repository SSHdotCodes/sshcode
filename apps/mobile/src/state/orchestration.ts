import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createArchiveChangesAtomFamily } from "@t3tools/client-runtime/state/threads";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  archiveChangesAtom: createArchiveChangesAtomFamily(environmentShell.stateValueAtom),
});
