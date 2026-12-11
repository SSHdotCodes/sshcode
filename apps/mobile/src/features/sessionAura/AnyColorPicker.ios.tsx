import { ColorPicker, Host } from "@expo/ui/swift-ui";
import { labelsHidden } from "@expo/ui/swift-ui/modifiers";

/** The system color well: opens iOS's color picker for any color. */
export function AnyColorPicker(props: {
  readonly value: string;
  readonly onChange: (color: string) => void;
  readonly dark: boolean;
}) {
  return (
    <Host matchContents colorScheme={props.dark ? "dark" : "light"}>
      <ColorPicker
        label="Any color"
        selection={props.value}
        supportsOpacity={false}
        onSelectionChange={(color) => {
          const hex = /^#[0-9a-f]{6}/i.exec(color)?.[0];
          if (hex) props.onChange(hex.toLowerCase());
        }}
        modifiers={[labelsHidden()]}
      />
    </Host>
  );
}
