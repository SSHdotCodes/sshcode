import type { DesktopServerTrouble } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { watchServerTrouble } from "../lib/serverTrouble";

/** What the desktop app knows to be wrong with its own server; null while nothing is. */
export function useServerTrouble(): DesktopServerTrouble | null {
  const [trouble, setTrouble] = useState<DesktopServerTrouble | null>(null);
  useEffect(() => watchServerTrouble(setTrouble), []);
  return trouble;
}
