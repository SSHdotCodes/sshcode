import {
  createSwarmFinishWatcher,
  createSwarmWatcher,
  swarmHerd,
  type SwarmAgent,
} from "@t3tools/client-runtime/mascot-swarm";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { harnessMascotAgentId, harnessMascotForDriver } from "@t3tools/shared/harnessMascots";
import { harnessMascotIdentity } from "@t3tools/shared/harnessThemes";
import { useEffect, useEffectEvent, useRef } from "react";
import { useResolvedTheme } from "../hooks/useTheme";
import { useServerConfigs } from "../state/entities";
import { playShow, useShowPreference, type ShowId } from "./fun/shows";

/**
 * Watches one open chat: when its agent starts a swarm, the mascots of the models in it shake the
 * window and run across it; when the swarm has made it, they dance. Pass its subagents only while
 * they are live, since a cached chat that catches up looks like a swarm that just began.
 */
export function SwarmStampede({
  environmentId,
  startedHere,
  subagents,
}: {
  readonly environmentId: EnvironmentId;
  /** The chat's first message was sent from this view. */
  readonly startedHere: boolean;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent> | undefined;
}) {
  const [stampede] = useShowPreference("swarm-stampede");
  const [dance] = useShowPreference("victory-dance");
  const configs = useServerConfigs();
  const dark = useResolvedTheme() === "dark";
  const mascotOf = ({ subagent, model }: SwarmAgent) => {
    const { driver, providerInstanceId: instanceId, remote } = subagent;
    const settings = configs.get(remote?.environmentId ?? environmentId)?.settings;
    const agentId = harnessMascotAgentId(driver, settings?.providerInstances[instanceId]?.config);
    const identity = harnessMascotIdentity({ driver, instanceId, model, agentId });
    return harnessMascotForDriver(identity.driver, identity.agentId)?.id;
  };
  const play = useEffectEvent((show: ShowId, agents: ReadonlyArray<SwarmAgent>) => {
    if (!(show === "swarm-stampede" ? stampede : dance)) return;
    const herd = swarmHerd(agents.map(mascotOf).filter((id) => id !== undefined));
    if (herd.length > 0) void playShow(show, herd, dark);
  });
  const watcher = useRef<ReturnType<typeof createSwarmWatcher> | null>(null);
  const finish = useRef<ReturnType<typeof createSwarmFinishWatcher> | null>(null);
  // A view that was hidden and comes back finds a chat that went on without it.
  const newChat = useRef(startedHere);
  useEffect(() => {
    watcher.current = createSwarmWatcher((agents) => play("swarm-stampede", agents), {
      newChat: newChat.current,
    });
    finish.current = createSwarmFinishWatcher((agents) => play("victory-dance", agents));
    return () => {
      watcher.current?.dispose();
      finish.current?.dispose();
    };
  }, []);
  useEffect(() => {
    if (subagents === undefined) return;
    newChat.current = false;
    watcher.current?.update(subagents);
    finish.current?.update(subagents);
  }, [subagents]);
  return null;
}
