// @effect-diagnostics globalDate:off -- The usage window starts at midnight on the viewing device.
import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AutoModelReport,
} from "@t3tools/contracts";
import { modelPickGuidance } from "@t3tools/shared/modelPickEvidence";
import { Atom } from "effect/reactivity";

import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";

/** Every connected computer with Auto contributes, even when Usage is filtered to another one. */
export function createModelPickGuidanceAtom(
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "autoModelReport">,
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationsAtom">,
  sessions: Pick<ReturnType<typeof createEnvironmentSessionAtoms>, "sessionStateAtom">,
) {
  return Atom.family((sinceDay: string | null) => {
    // Same query key across screen visits and changes of the computer filter.
    const since = sinceDay && new Date(`${sinceDay}T00:00:00`).toISOString();
    return Atom.make((get) => {
      const reports: AutoModelReport["modelPicks"][] = [];
      let pending = false;
      if (since) {
        for (const [environmentId, { connection, serverConfig }] of get(
          presentations.presentationsAtom,
        )) {
          if (
            connection.phase !== "connected" ||
            !serverConfig?.environment.capabilities.autoModelRouting
          )
            continue;
          const session = get(sessions.sessionStateAtom(environmentId));
          if (
            session._tag !== "Success" ||
            !sessionGrantsScope(session.value, AuthSettingsWriteScope)
          )
            continue;
          const answer = get(
            server.autoModelReport({ environmentId, input: { since, forPicks: true } }),
          );
          if (answer._tag === "Initial") pending = true;
          if (answer._tag === "Success") reports.push(answer.value?.modelPicks);
        }
      }
      return { pending, guidance: modelPickGuidance(reports) };
    });
  });
}
