// @effect-diagnostics globalTimers:off - Ephemeral presentation timing, outside an Effect runtime.
import type { OrchestrationV2Subagent } from "@t3tools/contracts";
import type { HarnessMascotId } from "@t3tools/shared/harnessMascots";

import { isWorkingSubagent } from "./state/threadSubagents.ts";

/** This many subagents working at once are a swarm. */
const SWARM_SIZE = 3;
/** An agent starts its subagents one after another: a swarm is complete once none joined for this long. */
export const SWARM_GATHER_MS = 1200;
/** A swarm that keeps growing is reported after this long all the same. */
export const SWARM_GATHER_MAX_MS = 6000;

/** One working member of a swarm, with what tells its mascot. */
export interface SwarmAgent {
  readonly id: string;
  readonly subagent: OrchestrationV2Subagent;
  readonly model: string | null;
}

/** The subagents working right now. A workflow counts as the agents it is running. */
export function workingSwarmAgents(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
): ReadonlyArray<SwarmAgent> {
  return subagents.filter(isWorkingSubagent).flatMap((subagent): ReadonlyArray<SwarmAgent> => {
    const model = subagent.model ?? subagent.modelSelection?.model ?? null;
    if (subagent.workflow === undefined) return [{ id: subagent.id, subagent, model }];
    return subagent.workflow.agents
      .filter((agent) => agent.state === "running")
      .map((agent) => ({
        id: `${subagent.id}:agent:${agent.index}`,
        subagent,
        model: agent.model ?? model,
      }));
  });
}

/**
 * Reports each swarm that starts while a chat is watched, once, with everyone who joined it. A
 * swarm already under way when the watch begins stays quiet, as does one that only replaces the
 * agents that finish. A single straggler does not hold back the next swarm.
 *
 * Pass `newChat` for a chat with nothing before the watch: it can have a swarm by its first update.
 */
export function createSwarmWatcher(
  onSwarm: (agents: ReadonlyArray<SwarmAgent>) => void,
  { newChat = false, now = Date.now }: { newChat?: boolean; now?: () => number } = {},
) {
  let swarming = newChat ? false : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Null unless a swarm is gathering. */
  let gathering: { readonly until: number; readonly joined: Map<string, SwarmAgent> } | null = null;
  const report = () => {
    const agents = [...(gathering?.joined.values() ?? [])];
    gathering = null;
    onSwarm(agents);
  };
  return {
    update(subagents: ReadonlyArray<OrchestrationV2Subagent>) {
      const working = workingSwarmAgents(subagents);
      if (swarming === undefined) {
        swarming = working.length >= SWARM_SIZE;
        return;
      }
      if (!swarming && working.length >= SWARM_SIZE) {
        swarming = true;
        gathering ??= { until: now() + SWARM_GATHER_MAX_MS, joined: new Map() };
      } else if (working.length <= 1) {
        swarming = false;
      }
      if (gathering === null) return;
      const { joined, until } = gathering;
      const before = joined.size;
      for (const agent of working) joined.set(agent.id, agent);
      if (joined.size === before) return;
      clearTimeout(timer);
      timer = setTimeout(report, Math.min(SWARM_GATHER_MS, Math.max(0, until - now())));
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

/** A swarm that stays empty this long is over: an agent often sends the next ones right away. */
export const SWARM_OVER_MS = 1500;

/**
 * Reports a swarm once all of it has finished and most of it worked out, with those that did. One
 * already under way when the watch begins counts too: its end is seen all the same.
 */
export function createSwarmFinishWatcher(onFinish: (agents: ReadonlyArray<SwarmAgent>) => void) {
  const members = new Map<string, SwarmAgent>();
  let swarm = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    update(subagents: ReadonlyArray<OrchestrationV2Subagent>) {
      clearTimeout(timer);
      const working = workingSwarmAgents(subagents);
      for (const agent of working) members.set(agent.id, agent);
      swarm ||= working.length >= SWARM_SIZE;
      if (working.length > 0) return;
      if (!swarm) {
        members.clear();
        return;
      }
      timer = setTimeout(() => {
        const completed = new Set(
          subagents.flatMap(({ id, status, workflow }) =>
            workflow === undefined
              ? status === "completed"
                ? [id as string]
                : []
              : workflow.agents
                  .filter((agent) => agent.state === "completed")
                  .map((agent) => `${id}:agent:${agent.index}`),
          ),
        );
        const all = [...members.values()];
        const done = all.filter(({ id }) => completed.has(id));
        members.clear();
        swarm = false;
        if (done.length * 2 > all.length) onFinish(done);
      }, SWARM_OVER_MS);
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

const HERD_MIN = 12;
const HERD_MAX = 24;

/** The mascots that run for a swarm: every model's at least once, the rest as the agents are split. */
export function swarmHerd(agents: ReadonlyArray<HarnessMascotId>): ReadonlyArray<HarnessMascotId> {
  if (agents.length === 0) return [];
  const kinds = [...new Set(agents)];
  const size = Math.min(HERD_MAX, Math.max(HERD_MIN, agents.length * 3));
  return Array.from(
    { length: size },
    (_, index) => kinds[index] ?? agents[(index - kinds.length) % agents.length]!,
  );
}
