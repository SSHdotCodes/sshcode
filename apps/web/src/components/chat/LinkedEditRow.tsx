import { copyHiddenField } from "../../lib/copyHiddenField";
import { usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useTurnItemDetail } from "~/state/queries";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";

type LinkedEditItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;

export function LinkedEditRow({
  item,
  projected,
  environmentId,
}: {
  readonly item: LinkedEditItem & {
    readonly linkedEdit: NonNullable<LinkedEditItem["linkedEdit"]>;
  };
  readonly projected: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
}) {
  const { linkId, editId, peer } = item.linkedEdit;
  const hidden = usePrivacyMode();
  const label = usePrivacyLabel();
  const name = hidden ? label("Chat", linkId, peer) : peer;
  const pathLabel = (path: string) => label("File", path, path);
  const threadId = item.threadId;
  const allowed = useAtomValue(
    serverEnvironment.threadLinksEdits.permissionAtom(environmentId, {
      action: "undo",
      threadId,
      linkId,
      editId,
    }),
  );
  const command = useAtomCommand(serverEnvironment.threadLinksEdits, { reportFailure: false });
  const [available, setAvailable] = useState<boolean | null>(null);
  const [undone, setUndone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | readonly string[] | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const revision = turnItemDetailRevision(item);
  const detail = useTurnItemDetail(
    diffOpen && item.diffStr === undefined && item.diffOmitted
      ? {
          environmentId,
          threadId: projected.sourceThreadId,
          itemId: projected.sourceItemId,
          revision,
        }
      : null,
  );
  const diff =
    item.diffStr ??
    (detail.data?.item?.type === "file_change" ? detail.data.item.diffStr : undefined);

  useEffect(() => {
    if (!allowed) return;
    let active = true;
    void command({ environmentId, input: { action: "status", threadId, linkId, editId } }).then(
      (result) => {
        if (active && result._tag === "Success") setAvailable(result.value.available);
      },
    );
    return () => {
      active = false;
    };
  }, [allowed, command, editId, environmentId, linkId, threadId]);

  const undo = async (action: "undo" | "undo-all") => {
    setBusy(true);
    setError(null);
    const result = await command({ environmentId, input: { action, threadId, linkId, editId } });
    setBusy(false);
    if (result._tag !== "Success") {
      setError("Could not undo the linked edit.");
    } else if (result.value.conflicts?.length) {
      setError(result.value.conflicts);
    } else {
      setAvailable(result.value.available);
      if ((result.value.undone ?? 0) > 0) setUndone(true);
    }
  };

  return (
    <section
      aria-label="Linked edit"
      className="grid gap-2 rounded-lg border border-border p-3 text-sm"
    >
      <div className="font-medium">
        {(!hidden ? item.title : null) ?? `Edited by linked chat “${name}”`}
      </div>
      <div className="break-all text-xs text-muted-foreground">
        {(
          item.changes?.map(({ path }) => pathLabel(path)).join(", ") ?? pathLabel(item.fileName)
        ).replace(/\p{Cf}/gu, "")}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {item.diffStr || item.diffOmitted ? (
          <Button
            size="xs"
            variant="outline"
            aria-expanded={diffOpen}
            onClick={() => setDiffOpen(!diffOpen)}
          >
            Diff
          </Button>
        ) : null}
        {allowed && available === true ? (
          <>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void undo("undo")}>
              Undo
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void undo("undo-all")}
            >
              Undo all from “{name}”
            </Button>
          </>
        ) : null}
        {undone ? (
          <span className="text-xs text-muted-foreground">Undone</span>
        ) : available === false ? (
          <span className="text-xs text-muted-foreground">Undo no longer available</span>
        ) : null}
      </div>
      {diffOpen ? (
        <pre
          onCopy={diff ? copyHiddenField(hidden, diff) : undefined}
          className="max-h-64 overflow-auto rounded bg-muted p-2 text-xs"
        >
          {hidden && diff
            ? diff.replace(
                /^(--- a\/|\+\+\+ b\/)(.+)$/gm,
                (_line, prefix: string, path: string) => prefix + pathLabel(path),
              )
            : (diff ?? (detail.isPending ? "Loading diff…" : "Diff unavailable."))}
        </pre>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {typeof error === "string"
            ? error
            : `Changed since this edit: ${error
                .map(pathLabel)
                .join(", ")
                .replace(/\p{Cf}/gu, "")}`}
        </p>
      )}
    </section>
  );
}
