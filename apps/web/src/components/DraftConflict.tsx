import { useAtomValue } from "@effect/atom-react";
import { draftConflictAtom } from "@t3tools/client-runtime/state/composer-sync";
import { usePrivacyMode } from "../hooks/usePrivacyMode";
import { Button } from "./ui/button";

export function DraftConflict({ draftKey }: { draftKey: string }) {
  const conflict = useAtomValue(draftConflictAtom(draftKey));
  const privateMode = usePrivacyMode();
  if (!conflict || privateMode) return null;
  return (
    <div
      role="status"
      className="mb-1 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted px-3 py-2 text-xs"
    >
      <div className="min-w-0 flex-1 basis-44">
        <div className="font-medium">
          {conflict.other ? "Another device edited this draft" : "Draft cleared on another device"}
        </div>
        {conflict.other ? (
          <div className="truncate text-muted-foreground">{conflict.other}</div>
        ) : null}
      </div>
      <Button size="xs" variant="outline" type="button" onClick={() => conflict.choose("mine")}>
        Keep mine
      </Button>
      <Button size="xs" variant="outline" type="button" onClick={() => conflict.choose("other")}>
        {conflict.other ? "Use other" : "Clear here"}
      </Button>
    </div>
  );
}
