import { RESERVED_THEME_IDS } from "@t3tools/shared/themePalettes";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";

type NamedTheme = { readonly id: string; readonly label: string };

export function useThemeName() {
  const privateLabel = usePrivacyLabel();
  return (theme: NamedTheme, label = theme.label) =>
    RESERVED_THEME_IDS.has(theme.id) ? label : privateLabel("Theme", theme.id, label);
}

// A save or import toast can still be on screen when the setting changes.
function ToastThemeNames({ themes }: { themes: readonly NamedTheme[] }) {
  const name = useThemeName();
  return themes.map((theme) => name(theme)).join(", ");
}

export function toastThemeNames(themes: readonly NamedTheme[]) {
  return <ToastThemeNames themes={themes} />;
}

export function themeToastTitle(theme: NamedTheme, action: string) {
  return (
    <>
      {toastThemeNames([theme])} {action}
    </>
  );
}
