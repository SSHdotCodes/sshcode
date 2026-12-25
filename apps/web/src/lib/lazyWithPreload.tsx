import { type ComponentType, lazy, type ReactNode, Suspense, useState } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "./chunkReloadGuard";

/** `lazy` for a chunk that is asked for again while the server is away. */
export const lazyChunk = <T extends ComponentType<any>>(load: () => Promise<{ default: T }>) =>
  lazy(() => trackRequiredChunkLoad(load));

/**
 * A component in its own chunk that renders straight away once `preload` has run, so a
 * dialog or panel fetched while the app was idle opens as if it had been there all along.
 * Without a preload `whileLoading` shows first, and React then keeps it up for at least
 * 300 ms, however fast the chunk arrives.
 */
export function lazyWithPreload<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  whileLoading: (props: Props) => ReactNode = () => null,
) {
  let loaded: ComponentType<Props> | undefined;
  const fetch = () => load().then((component) => ({ default: (loaded = component) }));
  const Waiting = lazy(() => trackRequiredChunkLoad(fetch)) as unknown as ComponentType<Props>;

  function Preloadable(props: Props) {
    // Chosen once per mount: a preload that finishes later must not remount what is showing.
    const [Component] = useState(() => loaded ?? Waiting);
    return (
      <Suspense fallback={whileLoading(props)}>
        <Component {...props} />
      </Suspense>
    );
  }
  return Object.assign(Preloadable, { preload: () => preloadChunk(fetch) });
}
