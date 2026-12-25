import { useState } from "react";

import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { normalizeIntervalSeconds } from "./SettingsPanels.logic";

/**
 * How often background work runs, in seconds. An edit is saved once it is done, because the steps
 * on the way mean something too: 3 on the way to 300 runs it every 3 seconds, and an emptied
 * field is no 0, which turns it off.
 */
export function IntervalSecondsField({
  label,
  value,
  min = 0,
  step,
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly min?: number;
  readonly step: number;
  readonly onCommit: (seconds: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(value);
  const [savedValue, setSavedValue] = useState(value);
  if (savedValue !== value) {
    setSavedValue(value);
    setDraft(value);
  }

  return (
    <div className="flex shrink-0 items-center gap-2">
      <NumberField
        value={draft}
        min={min}
        step={step}
        size="sm"
        className="w-32"
        onValueChange={setDraft}
        onValueCommitted={(next) => {
          const seconds = next === null ? value : normalizeIntervalSeconds(next, min);
          setDraft(seconds);
          if (seconds !== value) onCommit(seconds);
        }}
      >
        <NumberFieldGroup>
          <NumberFieldDecrement aria-label={`Decrease ${label}`} />
          <NumberFieldInput aria-label={`${label} in seconds`} />
          <NumberFieldIncrement aria-label={`Increase ${label}`} />
        </NumberFieldGroup>
      </NumberField>
      <span className="text-xs text-muted-foreground">seconds</span>
    </div>
  );
}
