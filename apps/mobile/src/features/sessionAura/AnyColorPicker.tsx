/** The system color picker exists on iOS only; Android offers the preset colors. */
export function AnyColorPicker(_props: {
  readonly value: string;
  readonly onChange: (color: string) => void;
  readonly dark: boolean;
}) {
  return null;
}
