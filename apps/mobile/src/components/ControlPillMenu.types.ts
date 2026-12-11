import type { MenuView } from "@react-native-menu/menu";
import type { ComponentProps, ReactNode } from "react";
import type { AccessibilityProps, ViewProps } from "react-native";

export type ControlPillMenuProps = Omit<
  ComponentProps<typeof MenuView>,
  "children" | "themeVariant"
> &
  Pick<
    AccessibilityProps,
    | "accessible"
    | "accessibilityLabel"
    | "accessibilityRole"
    | "accessibilityElementsHidden"
    | "importantForAccessibility"
  > &
  Pick<ViewProps, "hitSlop"> & {
    readonly children: ReactNode;
    readonly className?: string;
  };
