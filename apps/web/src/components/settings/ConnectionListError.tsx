import { useState } from "react";
import { Button } from "../ui/button";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { formatConnectionTime } from "./settingsTime";

export function ConnectionListError({
  title,
  detail,
  onRetry,
  pending,
}: {
  title: string;
  detail: string | null;
  onRetry: () => void;
  pending?: boolean;
}) {
  const [noticedAt] = useState(() => formatConnectionTime(Date.now()));
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div>
          <p role="alert" className="text-sm font-medium text-warning-foreground">
            {title}
          </p>
          <p className="text-xs text-muted-foreground">
            {detail && <>{detail} · </>}First seen {noticedAt}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={onRetry} disabled={pending}>
          {pending ? "Refreshing…" : "Try again"}
        </Button>
      </div>
    </div>
  );
}
