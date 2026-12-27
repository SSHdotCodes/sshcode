import type { Ref } from "react";

import { Button } from "./ui/button";
import { Input } from "./ui/input";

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
  readonly inputRef?: Ref<HTMLInputElement>;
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
        <Input
          ref={inputRef}
          aria-label="Add an idea"
          placeholder="Add an idea…"
          maxLength={10_000}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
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
