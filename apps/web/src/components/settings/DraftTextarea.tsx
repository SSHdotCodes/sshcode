import { useCommitOnBlur } from "../../hooks/useCommitOnBlur";
import { Textarea, type TextareaProps } from "../ui/textarea";

/**
 * `DraftInput` for longer text: Enter writes a new line, leaving the field saves. What is typed
 * stays while settings come in from a computer that connects or was changed elsewhere.
 */
export function DraftTextarea({
  value,
  onCommit,
  ...rest
}: Omit<TextareaProps, "value" | "onChange" | "defaultValue"> & {
  readonly value: string;
  readonly onCommit: (next: string) => void;
}) {
  const draft = useCommitOnBlur<HTMLTextAreaElement>(value, onCommit);
  return <Textarea {...rest} value={draft.value} onChange={draft.onChange} onBlur={draft.onBlur} />;
}
