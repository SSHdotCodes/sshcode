import type { Ref } from "react";

import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

/**
 * Notes' add field. Enter or Add adds the idea; leaving the field keeps the text as a draft,
 * so nothing is added by accident.
 */
export function NoteAddField({
  value,
  disabled,
  canAdd,
  inputRef,
  onChange,
  onAdd,
}: {
  readonly value: string;
  readonly disabled: boolean;
  /** False while an idea can be typed but not saved, such as without a connection. */
  readonly canAdd: boolean;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  readonly onChange: (value: string) => void;
  readonly onAdd: () => void;
}) {
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onAdd();
      }}
    >
      <div className="min-w-0 flex-1">
        <Textarea
          ref={inputRef}
          size="compact"
          rows={1}
          aria-label="Add an idea"
          placeholder="Add an idea…"
          maxLength={10_000}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            event.preventDefault();
            if (canAdd && value.trim()) event.currentTarget.form?.requestSubmit();
          }}
        />
      </div>
      {value.trim() ? (
        <Button type="submit" disabled={!canAdd}>
          Add
        </Button>
      ) : null}
    </form>
  );
}
