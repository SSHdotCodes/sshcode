import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";

import { preloadChunk, trackRequiredChunkLoad } from "./chunkReloadGuard";

/** `lazy` for a chunk that is asked for again while the server is away. */
export const lazyChunk = <T extends ComponentType<any>>(load: () => Promise<{ default: T }>) =>
  lazy(() => trackRequiredChunkLoad(load));

/** Shows nothing until its code is there, and then itself in the same moment. */
function arriving<Props extends object>(
  fetch: () => Promise<{ default: ComponentType<Props> }>,
  dismiss?: (props: Props) => void,
) {
  type Arrived = { readonly Component: ComponentType<Props> } | { readonly error: unknown };
  return function Arriving(props: Props) {
    const [arrived, setArrived] = useState<Arrived | null>(null);
    useEffect(() => {
      let mounted = true;
      const arrive = (next: Arrived) => {
        if (mounted) setArrived(next);
      };
      trackRequiredChunkLoad(fetch).then(
        (module) => arrive({ Component: module.default }),
        (error: unknown) => arrive({ error }),
      );
      return () => {
        mounted = false;
      };
    }, []);
    // While the dialog has no surface, every press is outside it. Hand dismissal
    // over to the real dialog as soon as it mounts.
    useLayoutEffect(() => {
      if (!dismiss || arrived !== null) return;
      const outside = () => dismiss(props);
      const escape = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        dismiss(props);
      };
      window.addEventListener("pointerdown", outside, true);
      window.addEventListener("keydown", escape, true);
      return () => {
        window.removeEventListener("pointerdown", outside, true);
        window.removeEventListener("keydown", escape, true);
      };
    }, [arrived, props]);
    if (arrived === null) return null;
    if ("error" in arrived) throw arrived.error;
    return <arrived.Component {...props} />;
  };
}

/**
 * A component in its own chunk that renders straight away once `preload` has run, so a
 * dialog or panel fetched while the app was idle opens as if it had been there all along.
 * Without a preload `whileLoading` shows first, and React then keeps it up for at least
 * 300 ms, however fast the chunk arrives. That spares a flashing spinner; a component
 * without `whileLoading` has none to spare and shows as soon as it is there.
 */
export function lazyWithPreload<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  pending?: ((props: Props) => ReactNode) | { dismiss: (props: Props) => void },
) {
  const whileLoading = typeof pending === "function" ? pending : undefined;
  let loaded: ComponentType<Props> | undefined;
  const fetch = () => load().then((component) => ({ default: (loaded = component) }));
  const Waiting = whileLoading
    ? (lazy(() => trackRequiredChunkLoad(fetch)) as unknown as ComponentType<Props>)
    : arriving(fetch, typeof pending === "object" ? pending.dismiss : undefined);

  function Preloadable(props: Props) {
    // Chosen once per mount: a preload that finishes later must not remount what is showing.
    const [Component] = useState(() => loaded ?? Waiting);
    return (
      <Suspense fallback={whileLoading?.(props)}>
        <Component {...props} />
      </Suspense>
    );
  }
  return Object.assign(Preloadable, { preload: () => preloadChunk(fetch) });
}
