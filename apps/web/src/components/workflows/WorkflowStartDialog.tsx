import type { WorkflowIssue } from "@t3tools/contracts";
import { CircleAlertIcon, PlayIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useKeptMessage } from "../../hooks/useKeptMessage";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { issueKey } from "./workflowGraph";

type Box = {
  readonly id: string;
  readonly label?: string | undefined;
  readonly text?: string | undefined;
};
const NO_BOXES: ReadonlyArray<Box> = [];

/** Asks for the task a run should do; blocking issues show instead of the form. */
export function WorkflowStartDialog({
  draftKey,
  open,
  onOpenChange,
  workflowName,
  updatedAt,
  issues,
  onShowIssues,
  onStart,
  initialTask = "",
  nodes = NO_BOXES,
}: {
  readonly draftKey: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The workflow can be deleted elsewhere while the task is being written. */
  readonly workflowName: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly issues: ReadonlyArray<WorkflowIssue>;
  readonly onShowIssues: () => void;
  /** Null once the run started; otherwise what went wrong, and the task stays for the next try. */
  readonly onStart: (task: string) => Promise<string | null>;
  /** Prefills the task, e.g. to run a finished run again. */
  readonly initialTask?: string;
  /** The boxes on the canvas, so an issue can name the one it is about. */
  readonly nodes?: ReadonlyArray<Box>;
}) {
  const { text, setText, clearSent } = useKeptMessage(draftKey);
  const [prefill, setPrefill] = useState(text ? "" : initialTask);
  const task = text || prefill;
  const trimmed = task.trim();
  const over = trimmed.length - 20_000;
  const taskRef = useRef<HTMLTextAreaElement>(null);
  const pending = useRef(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState(open ? updatedAt : null);
  if (!open && opened !== null) setOpened(null);
  if (open && opened === null) setOpened(updatedAt);
  const changed = open && opened !== null && updatedAt !== undefined && opened !== updatedAt;
  const blocked = !changed && issues.length > 0;
  const disabled =
    !trimmed || over > 0 || starting || blocked || changed || workflowName === undefined;
  const boxName = (id: string) => {
    const node = nodes.find((entry) => entry.id === id);
    return node?.label?.trim() || node?.text?.trim().split("\n", 1)[0]?.slice(0, 40);
  };
  const submit = async () => {
    if (disabled || pending.current) return;
    pending.current = true;
    setStarting(true);
    setError(null);
    try {
      const failure = await onStart(trimmed);
      if (failure === null) {
        if (clearSent()) setPrefill("");
      } else setError(failure);
    } finally {
      pending.current = false;
      setStarting(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg" initialFocus={blocked ? true : taskRef}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {workflowName === undefined ? "Workflow unavailable" : `Start ${workflowName}`}
            </DialogTitle>
            <DialogDescription>
              {workflowName === undefined
                ? "This workflow is gone. You can still copy your task."
                : changed
                  ? "This workflow changed. Check it and open this dialog again. Your task stays here."
                  : "The lead gets this task and hands work down the boxes you drew."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {blocked ? (
              <div className="flex flex-col gap-2">
                <p className="text-sm">Fix these first:</p>
                <ul className="flex flex-col gap-1.5">
                  {issues.slice(0, 6).map((issue) => (
                    <li
                      key={issueKey(issue)}
                      className="flex items-start gap-2 text-sm text-destructive"
                    >
                      <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                      {issue.nodeId && boxName(issue.nodeId)
                        ? `${boxName(issue.nodeId)}: ${issue.message}`
                        : issue.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <Textarea
                ref={taskRef}
                aria-label="Task"
                placeholder="What should this run do?"
                value={task}
                readOnly={starting}
                aria-invalid={over > 0}
                onChange={(event) => {
                  setPrefill("");
                  setText(event.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
            )}
            {!blocked && over > 0 ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {over} over the 20,000 character limit.
              </p>
            ) : error ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            {blocked ? (
              <Button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onShowIssues();
                }}
              >
                Show on canvas
              </Button>
            ) : (
              <Button type="submit" disabled={disabled}>
                {starting ? <Spinner /> : <PlayIcon />}
                Start run
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
