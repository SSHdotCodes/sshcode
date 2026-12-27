import {
  createSwarmWatcher,
  swarmHerd,
  type SwarmAgent,
} from "@t3tools/client-runtime/mascot-swarm";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import {
  harnessMascotAgentId,
  harnessMascotForDriver,
  type HarnessMascotId,
} from "@t3tools/shared/harnessMascots";
import { harnessMascotIdentity } from "@t3tools/shared/harnessThemes";
import * as Schema from "effect/Schema";
import { useEffect, useEffectEvent, useRef, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { appHasAttention } from "../appAttention";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useResolvedTheme } from "../hooks/useTheme";
import { useServerConfigs } from "../state/entities";

/** Saved on this device, as the desktop pet is. Off until someone wants the show. */
export const useSwarmStampedePreference = () =>
  useLocalStorage("sshcode.swarm-stampede", false, Schema.Boolean);

type Stampede = {
  readonly herd: ReadonlyArray<HarnessMascotId>;
  readonly Herd: ComponentType<{
    readonly herd: ReadonlyArray<HarnessMascotId>;
    readonly onDone: () => void;
  }>;
};
/** One for the window, whichever of its chats it is for. */
const useStampede = create<{ readonly stampede: Stampede | null }>(() => ({ stampede: null }));
const endStampede = () => useStampede.setState({ stampede: null });

async function startStampede(herd: ReadonlyArray<HarnessMascotId>, dark: boolean) {
  const { loadHerd, StampedeHerd } = await import("./StampedeHerd");
  await loadHerd(herd, dark);
  if (useStampede.getState().stampede === null)
    useStampede.setState({ stampede: { herd, Herd: StampedeHerd } });
}

/**
 * Watches one open chat: when its agent starts a swarm, the mascots of the models in it shake the
 * window and run across it. Pass its subagents only while they are live, since a cached chat that
 * catches up looks like a swarm that just began.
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
  const [enabled] = useSwarmStampedePreference();
  const configs = useServerConfigs();
  const dark = useResolvedTheme() === "dark";
  const mascotOf = ({ subagent, model }: SwarmAgent) => {
    const { driver, providerInstanceId: instanceId, remote } = subagent;
    const settings = configs.get(remote?.environmentId ?? environmentId)?.settings;
    const agentId = harnessMascotAgentId(driver, settings?.providerInstances[instanceId]?.config);
    const identity = harnessMascotIdentity({ driver, instanceId, model, agentId });
    return harnessMascotForDriver(identity.driver, identity.agentId)?.id;
  };
  const onSwarm = useEffectEvent((agents: ReadonlyArray<SwarmAgent>) => {
    if (
      !enabled ||
      !appHasAttention() ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const herd = swarmHerd(agents.map(mascotOf).filter((id) => id !== undefined));
    // Decoration: without its pictures there is nothing to show or to say.
    if (herd.length > 0) startStampede(herd, dark).catch(() => {});
  });
  const watcher = useRef<ReturnType<typeof createSwarmWatcher> | null>(null);
  // A view that was hidden and comes back finds a chat that went on without it.
  const newChat = useRef(startedHere);
  useEffect(() => {
    watcher.current = createSwarmWatcher((agents) => onSwarm(agents), {
      newChat: newChat.current,
    });
    return () => watcher.current?.dispose();
  }, []);
  useEffect(() => {
    if (subagents === undefined) return;
    newChat.current = false;
    watcher.current?.update(subagents);
  }, [subagents]);
  return null;
}

export function SwarmStampedeHost() {
  const stampede = useStampede((state) => state.stampede);
  return stampede === null
    ? null
    : createPortal(<stampede.Herd herd={stampede.herd} onDone={endStampede} />, document.body);
}
