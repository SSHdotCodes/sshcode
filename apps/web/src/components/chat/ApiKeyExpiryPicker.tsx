import { useNowMinuteMs } from "../../hooks/useNowMinute";
import {
  API_KEY_EXPIRY_PRESETS,
  apiKeyExpiryFromDays,
  apiKeyCustomExpiry,
  apiKeyExpiryLabel,
} from "@t3tools/client-runtime/secret-request";
import { useState } from "react";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const CUSTOM = "Custom date";

export function ApiKeyExpiryPicker(props: {
  readonly value: number | null;
  readonly onChange: (value: number | null) => void;
  readonly disabled?: boolean;
}) {
  const nowMs = useNowMinuteMs();
  const [openedAt] = useState(Date.now);
  const [preset, setPreset] = useState(() => {
    const match = API_KEY_EXPIRY_PRESETS.find(({ days }) =>
      props.value === null
        ? days === null
        : days !== null && Math.abs(props.value - openedAt - days * 86_400_000) < 60_000,
    );
    return match ? { label: match.label, value: props.value } : null;
  });
  const [custom, setCustom] = useState(false);
  const selectedPreset = preset?.value === props.value ? preset.label : null;
  const showCustom = custom || selectedPreset === null;
  const date = props.value === null ? null : new Date(props.value);
  // While a year is typed it runs through 0002 and 0020: written any shorter, the field empties itself.
  const dateValue = date
    ? `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
    : "";
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs text-muted-foreground">{apiKeyExpiryLabel(props.value)}</span>
      <ToggleGroup
        aria-label="Delete the key"
        className="max-w-full flex-wrap"
        value={[custom ? CUSTOM : (selectedPreset ?? CUSTOM)]}
        disabled={props.disabled}
        onValueChange={([choice]) => {
          if (choice === undefined) return;
          setCustom(choice === CUSTOM);
          if (choice === CUSTOM) return;
          const { label, days } = API_KEY_EXPIRY_PRESETS.find((item) => item.label === choice)!;
          const value = apiKeyExpiryFromDays(days, Date.now());
          setPreset({ label, value });
          props.onChange(value);
        }}
      >
        {API_KEY_EXPIRY_PRESETS.map(({ label }) => (
          <Toggle key={label} value={label}>
            {label}
          </Toggle>
        ))}
        <Toggle value={CUSTOM}>{CUSTOM}</Toggle>
      </ToggleGroup>
      {showCustom ? (
        <Input
          type="date"
          aria-label="API key deletion date"
          min={new Date(nowMs).toLocaleDateString("en-CA")}
          value={dateValue}
          disabled={props.disabled}
          onChange={(event) => {
            const next = apiKeyCustomExpiry(event.currentTarget.value);
            if (next !== null) {
              setPreset(null);
              props.onChange(next);
            }
          }}
        />
      ) : null}
    </div>
  );
}
