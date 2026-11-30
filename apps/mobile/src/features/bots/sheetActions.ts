import type { AndroidHeaderAction } from "../../components/AndroidScreenHeader";

/** The Android header action for a sheet's own trailing button; none for the default Done. */
export function androidSheetActions(
  action:
    | { readonly label: string; readonly onPress: () => void; readonly disabled?: boolean }
    | undefined,
): AndroidHeaderAction[] {
  if (action === undefined) return [];
  return [
    {
      accessibilityLabel: action.label,
      icon: "checkmark",
      onPress: action.onPress,
      disabled: action.disabled === true,
    },
  ];
}
