import { AuthTerminalOperateScope } from "@t3tools/contracts";
import { useLayoutEffect, useRef, useState } from "react";

import { preloadChunk } from "../lib/chunkReloadGuard";
import { lazyWithPreload } from "../lib/lazyWithPreload";
import { cn } from "../lib/utils";
import { useEnvironmentScope } from "../state/session";

import type { ThreadTerminalDrawerProps } from "./ThreadTerminalDrawer";
import { Spinner } from "./ui/spinner";

interface Props extends ThreadTerminalDrawerProps {
  /** The computer has not said yet which terminals this chat has, so "none" would be a guess. */
  readonly sessionsPending?: boolean;
}

interface LoadingProps extends Props {
  onShellFocusChange?: (focused: boolean) => void;
}

function TerminalLoadingShell({
  mode,
  height,
  threadRef,
  visible = true,
  focusRequestId,
  autoFocus = true,
  onShellFocusChange,
}: LoadingProps) {
  const shell = useRef<HTMLElement>(null);
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  useLayoutEffect(() => {
    if (autoFocus && visible && canOperateTerminal) shell.current?.focus({ preventScroll: true });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each focus request must reclaim the pending shell.
  }, [autoFocus, visible, canOperateTerminal, focusRequestId]);
  return (
    <aside
      ref={shell}
      data-thread-terminal-drawer
      data-terminal-owner={mode === "panel" ? "right-panel" : "drawer"}
      tabIndex={-1}
      aria-label="Loading terminal"
      aria-busy="true"
      className={cn(
        "flex min-h-0 min-w-0 shrink-0 items-center justify-center overflow-hidden bg-background",
        mode !== "panel" && "border-t border-border/80",
      )}
      style={
        mode === "panel"
          ? { height: "100%", flex: 1 }
          : { height, minHeight: 180, maxHeight: "75vh" }
      }
      onFocus={() => onShellFocusChange?.(true)}
      onBlur={(event) => {
        // Leaving the window blurs the shell too, but it stays the active element.
        if (document.activeElement !== event.currentTarget) onShellFocusChange?.(false);
      }}
      onKeyDown={(event) => {
        // Drop input until the renderer is ready; keep Tab and modified shortcuts available.
        if (event.key !== "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
        }
      }}
      onPaste={(event) => event.preventDefault()}
    >
      <Spinner size="md" tone="muted" />
    </aside>
  );
}

export const TerminalDrawer = lazyWithPreload<LoadingProps>(
  () => import("./ThreadTerminalDrawer").then((module) => module.default),
  (props) => <TerminalLoadingShell {...props} />,
);

/** Has the terminal's code, engine and fonts there before the drawer is opened. */
export function prepareTerminal() {
  TerminalDrawer.preload();
  preloadChunk(() =>
    import("./ThreadTerminalDrawer").then((module) => module.prepareGhosttyTerminal()),
  );
}

/** Keep dormant chats out of the terminal renderer; retain live sessions once mounted. */
export default function LazyThreadTerminalDrawer(props: Props) {
  const needed = props.visible !== false || props.terminalIds.length > 0;
  const [activated, setActivated] = useState(needed);
  const [releasedRequest, setReleasedRequest] = useState<number | null>(null);
  if (needed && !activated) setActivated(true);
  if (!needed && !activated) return null;
  // Loading the session list and the renderer may replace the shell twice.
  // Only a new focus request should undo a click back into the message box.
  const drawerProps = {
    ...props,
    autoFocus: props.autoFocus !== false && releasedRequest !== props.focusRequestId,
    onShellFocusChange: (focused: boolean) =>
      setReleasedRequest(focused ? null : props.focusRequestId),
  };
  if (props.sessionsPending && props.terminalIds.length === 0) {
    return <TerminalLoadingShell {...drawerProps} />;
  }
  return <TerminalDrawer {...drawerProps} />;
}
