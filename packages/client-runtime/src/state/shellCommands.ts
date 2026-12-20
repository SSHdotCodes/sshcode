import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export function createShellEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    openInEditor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:open-in-editor",
      tag: WS_METHODS.shellOpenInEditor,
    }),
    /** Whether a listed Mac app (Skydive) is installed and open on the environment's Mac. */
    macAppStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:shell:mac-app-status",
      tag: WS_METHODS.shellMacAppStatus,
      staleTimeMs: 15_000,
      revalidateOnRemount: true,
    }),
    openMacApp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:open-mac-app",
      tag: WS_METHODS.shellOpenMacApp,
    }),
  };
}
