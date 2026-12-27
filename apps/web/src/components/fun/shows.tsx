import type { HarnessMascotId } from "@t3tools/shared/harnessMascots";
import * as Schema from "effect/Schema";
import type { ComponentType } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

import { appHasAttention } from "../../appAttention";
import { getLocalStorageItem, useLocalStorage } from "../../hooks/useLocalStorage";

export interface ShowProps {
  readonly herd: ReadonlyArray<HarnessMascotId>;
  readonly onDone: () => void;
}

/** Each loads its code and pictures only when it plays, so that nobody runs invisibly. */
const SHOWS = {
  "swarm-stampede": async (herd: ReadonlyArray<HarnessMascotId>, dark: boolean) => {
    const { loadHerd, StampedeHerd } = await import("../StampedeHerd");
    await loadHerd(herd, dark);
    return StampedeHerd;
  },
  "victory-dance": async (herd: ReadonlyArray<HarnessMascotId>) => {
    const { loadDancers, VictoryDance } = await import("./VictoryDance");
    await loadDancers(herd);
    return VictoryDance;
  },
  "merge-confetti": async () => (await import("./Confetti")).ConfettiShow,
} satisfies Record<
  string,
  (herd: ReadonlyArray<HarnessMascotId>, dark: boolean) => Promise<ComponentType<ShowProps>>
>;
export type ShowId = keyof typeof SHOWS;

const showKey = (id: ShowId) => `sshcode.${id}`;

/** Saved on this device, as the desktop pet is. Off until someone wants the show. */
export const useShowPreference = (id: ShowId) =>
  useLocalStorage(showKey(id), false, Schema.Boolean);

export const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

/** One for the window, whichever of its chats it is for. */
const useStage = create<{
  readonly playing: {
    readonly herd: ShowProps["herd"];
    readonly Show: ComponentType<ShowProps>;
  } | null;
}>(() => ({ playing: null }));
const endShow = () => useStage.setState({ playing: null });

/** Plays a show once. Decoration: without its pictures there is nothing to show or to say. */
export async function playShow(id: ShowId, herd: ReadonlyArray<HarnessMascotId>, dark = false) {
  if (!appHasAttention() || window.matchMedia(reducedMotionQuery).matches) return;
  try {
    const Show = await SHOWS[id](herd, dark);
    if (useStage.getState().playing === null) useStage.setState({ playing: { herd, Show } });
  } catch {
    // Not worth a word.
  }
}

/** For places that act without rendering, such as a merge that went through. */
export function playShowIfOn(id: ShowId, herd: ReadonlyArray<HarnessMascotId> = []) {
  try {
    if (getLocalStorageItem(showKey(id), Schema.Boolean)) void playShow(id, herd);
  } catch {
    // An unreadable choice means no show.
  }
}

export function ShowStage() {
  const playing = useStage((state) => state.playing);
  return playing === null
    ? null
    : createPortal(<playing.Show herd={playing.herd} onDone={endShow} />, document.body);
}

/** A number from 0 to 1 that looks random, and is the same every time a piece is drawn. */
export function scatter(index: number, salt: number) {
  const noise = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return noise - Math.floor(noise);
}
