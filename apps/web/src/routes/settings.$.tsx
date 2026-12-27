import { createFileRoute, redirect } from "@tanstack/react-router";

/** An unknown settings address would otherwise open as a chat on a computer called "settings". */
export const Route = createFileRoute("/settings/$")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/general", replace: true });
  },
});
