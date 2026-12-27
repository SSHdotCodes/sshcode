import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import { startTransition, useEffect, useState } from "react";
import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";
import { isLoopbackHostname } from "../../environments/primary/target";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails, localKeepAliveEnvironmentIds } from "../../state/threads";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { onChatIntent, trackOpeningImages } from "./chatIntent";
import { prepareChatImages } from "./chatOpeningImages";
import { keptChatViewCapacity, type KeptChatView } from "./keptChatViews";

/** One short-lived, hidden Activity. Its editor and message data can be ready
 * before the click, but it must not take focus, mark read or run view effects. */
export function usePreparedChat(kept: readonly KeptChatView[]) {
  const [prepared, setPrepared] = useState<Omit<KeptChatView, "order"> | null>(null);
  const prepare = useStableCallback((key: string) => {
    if (kept.some((view) => view.threadKey === key) || keptChatViewCapacity() === 1) return;
    const ref = parseScopedThreadKey(key);
    if (
      !ref ||
      !localKeepAliveEnvironmentIds(
        appAtomRegistry.get(environmentCatalog.catalogValueAtom),
      ).includes(ref.environmentId)
    )
      return;
    const shell = readThreadShell(ref);
    if (!shell || shell.archivedAt || shell.deletedAt || shell.source.comparison) return;
    const target = resolveThreadRouteTarget(ref);
    if (target?.kind !== "server") return;
    const entry = { key, threadKey: key, target };
    const atom = environmentThreadDetails.stateAtom(ref);
    let ready = false;
    const hover = new AbortController();
    const read = () => {
      if (hover.signal.aborted || ready) return;
      const { data } = appAtomRegistry.get(atom);
      if (Option.isNone(data)) return;
      ready = true;
      const images = prepareChatImages(ref, data.value, hover.signal);
      trackOpeningImages(key, images);
      void images.then(
        () => {
          if (!hover.signal.aborted) startTransition(() => setPrepared(entry));
        },
        () => {},
      );
    };
    const release = appAtomRegistry.subscribe(atom, read);
    read();
    const stop = () => {
      if (hover.signal.aborted) return;
      hover.abort();
      clearTimeout(timer);
      release();
      if (ready)
        startTransition(() => setPrepared((current) => (current === entry ? null : current)));
    };
    const timer = setTimeout(stop, 3000);
    return stop;
  });
  useEffect(() => {
    if (!isElectron && !isLoopbackHostname(window.location.hostname)) return;
    return onChatIntent(prepare);
  }, [prepare]);
  return prepared;
}
