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

interface PendingView<Props> {
  dismiss?: (props: Props) => void;
  placeholder?: ReactNode | ((props: Props) => ReactNode);
}

function placeholderFor<Props>(view: PendingView<Props> | undefined, props: Props) {
  return typeof view?.placeholder === "function" ? view.placeholder(props) : view?.placeholder;
}

/** Replaces the placeholder as soon as the code arrives. */
function arriving<Props extends object>(
  fetch: () => Promise<{ default: ComponentType<Props> }>,
  pending?: PendingView<Props>,
) {
  const dismiss = pending?.dismiss;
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
    if (arrived === null) return placeholderFor(pending, props) ?? null;
    if ("error" in arrived) throw arrived.error;
    return <arrived.Component {...props} />;
  };
}

/**
 * A component in its own chunk that renders straight away once `preload` has run, so a
 * dialog or panel fetched while the app was idle opens as if it had been there all along.
 * Without a preload `whileLoading` shows first, and React then keeps it up for at least
 * 300 ms, however fast the chunk arrives. Use `placeholder` for an existing loading
 * state that should end as soon as the component is ready.
 */
export function lazyWithPreload<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  pending?: ((props: Props) => ReactNode) | PendingView<Props>,
) {
  const whileLoading = typeof pending === "function" ? pending : undefined;
  let loaded: ComponentType<Props> | undefined;
  const fetch = () => load().then((component) => ({ default: (loaded = component) }));
  const view = typeof pending === "object" ? pending : undefined;
  const Waiting = whileLoading
    ? (lazy(() => trackRequiredChunkLoad(fetch)) as unknown as ComponentType<Props>)
    : arriving(fetch, view);

  function Preloadable(props: Props) {
    // Chosen once per mount: a preload that finishes later must not remount what is showing.
    const [Component] = useState(() => loaded ?? Waiting);
    return (
      <Suspense fallback={whileLoading?.(props) ?? placeholderFor(view, props)}>
        <Component {...props} />
      </Suspense>
    );
  }
  return Object.assign(Preloadable, { preload: () => preloadChunk(fetch) });
}
