import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  addsChatToolOptIn,
  type EnvironmentId,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { WrenchIcon } from "lucide-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { Select, SelectItem, SelectTrigger, SelectPopup, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function ChatTools({
  environmentId,
  threadId,
  compact = false,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  /** An icon instead of the label, where a split pane needs the room for the title. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ThreadToolOverrides | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = useEnvironmentQuery(
    open ? serverEnvironment.toolsList({ environmentId, input: { threadId } }) : null,
  );
  const canWrite = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canEnableTools = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  const choices = draft ?? query.data?.overrides ?? {};
  const openTools = () => {
    setDraft(null);
    setError("");
    setOpen(true);
  };
  return (
    <>
      {compact ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Chat tools"
                className="shrink-0"
                onClick={openTools}
              />
            }
          >
            <WrenchIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">Chat tools</TooltipPopup>
        </Tooltip>
      ) : (
        <Button size="sm" variant="ghost" onClick={openTools}>
          Chat tools
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Chat tools</DialogTitle>
            <DialogDescription>
              Choose which MCP servers and skills this chat uses. Each follows its project and
              environment defaults until you change it.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {query.error && <p role="alert">Could not load tools for this chat.</p>}
            {query.isPending && !query.data && <p>Loading tools…</p>}
            {query.data &&
              (["mcpServers", "skills"] as const).map((group) => (
                <div key={group} className="mb-3 space-y-2">
                  <h3 className="text-sm font-medium">
                    {group === "mcpServers" ? "MCP servers" : "Skills"}
                  </h3>
                  {query.data![group].length === 0 && (
                    <p className="text-xs text-muted-foreground">
                      {group === "skills"
                        ? "No skills found."
                        : "Add servers in Settings › Skills & tools."}
                    </p>
                  )}
                  {query.data![group].map((item) => (
                    <div key={item.name} className="flex items-center justify-between gap-2">
                      <span>{item.name}</span>
                      <Select
                        disabled={!canWrite || busy}
                        value={
                          choices[group]?.[item.name] === undefined
                            ? "default"
                            : choices[group]?.[item.name]
                              ? "on"
                              : "off"
                        }
                        onValueChange={(v) => {
                          if (!v) return;
                          const next = { ...choices[group] };
                          if (v === "default") delete next[item.name];
                          else next[item.name] = v === "on";
                          setDraft({ ...choices, [group]: next });
                        }}
                      >
                        <SelectTrigger aria-label={item.name}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="default">
                            Default ({item.settingsEnabled ? "on" : "off"})
                          </SelectItem>
                          <SelectItem
                            value="on"
                            disabled={
                              !canEnableTools &&
                              query.data?.overrides?.[group]?.[item.name] !== true
                            }
                          >
                            On
                          </SelectItem>
                          <SelectItem value="off">Off</SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  ))}
                </div>
              ))}
            {error && <p role="alert">{error}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
            <Button
              disabled={
                !canWrite ||
                busy ||
                !draft ||
                (!canEnableTools && addsChatToolOptIn(query.data?.overrides, draft))
              }
              onClick={async () => {
                if (!draft) return;
                setBusy(true);
                try {
                  const result = await save({
                    environmentId,
                    input: { threadId, toolOverrides: draft },
                  });
                  if (result._tag === "Success") {
                    query.refresh();
                    setOpen(false);
                  } else setError("Could not change tools. Finish the current turn and try again.");
                } finally {
                  setBusy(false);
                }
              }}
            >
              Apply
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
