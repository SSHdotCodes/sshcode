import { ArchiveX } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";

/**
 * Unarchive for one archived row. A second click while the first is on its way would only be
 * refused ("Thread … is not archived"), so it stays off until the refreshed list drops the row,
 * and comes back only when unarchiving failed.
 */
export function UnarchiveButton({ unarchive }: { readonly unarchive: () => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className="shrink-0"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void unarchive().then((done) => {
          if (!done) setBusy(false);
        });
      }}
    >
      <ArchiveX className="size-3.5" />
      <span>Unarchive</span>
    </Button>
  );
}
