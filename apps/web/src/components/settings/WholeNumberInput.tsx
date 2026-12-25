import { useCommitOnBlur } from "../../hooks/useCommitOnBlur";
import { Input } from "../ui/input";

/**
 * A whole number that is saved once the edit is done, never at each key: on the way to 30, a
 * saved 3 would already take effect. `null` is a value that differs between computers.
 */
export function WholeNumberInput({
  label,
  value,
  min,
  max,
  disabled,
  className,
  onCommit,
}: {
  readonly label: string;
  readonly value: number | null;
  readonly min: number;
  readonly max: number;
  readonly disabled?: boolean;
  readonly className: string;
  readonly onCommit: (value: number) => void;
}) {
  const draft = useCommitOnBlur(value === null ? "" : String(value), (text) => {
    // Number(), not parseInt: "3.5" must be rejected, not saved as 3.
    const next = Number(text);
    if (Number.isInteger(next) && next >= min && next <= max) onCommit(next);
  });

  return (
    <Input
      {...draft}
      size="sm"
      type="number"
      min={min}
      max={max}
      disabled={disabled}
      className={className}
      placeholder={value === null ? "Mixed" : undefined}
      aria-label={label}
    />
  );
}
