import { showBootMessage } from "./bootMessage";

/** Shows startup failures before React can replace the boot splash. */
export function showBootError(error: unknown) {
  console.error("SSHCode failed to start.", error);
  showBootMessage(
    [
      "SSHCode could not load.",
      ...(import.meta.env.DEV && error instanceof Error ? [error.message] : []),
    ],
    { label: "Reload", onClick: () => window.location.reload() },
  );
}
