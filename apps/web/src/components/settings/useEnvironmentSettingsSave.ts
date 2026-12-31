import type { EnvironmentId, ServerSettingsPatch } from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/** One environment's settings writes, shared by the skill and MCP server sections. */
export function useEnvironmentSettingsSave(environmentId: EnvironmentId) {
  const update = useAtomCommand(serverEnvironment.updateSettings, {
    label: "MCP server settings",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (patch: ServerSettingsPatch): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const result = await update({ environmentId, input: { patch } });
      if (result._tag === "Success") return true;
      setError("This computer could not save the change.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { save, busy, error, setError };
}
