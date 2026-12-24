import { useEffect } from "react";

import { applyAppearanceContrast } from "~/appearanceContrast";
import { applyAppearanceFontVariables } from "~/appearanceFonts";
import { useClientSettings } from "../hooks/useSettings";
import { questPanelRole } from "../questBridge";

/** Puts the appearance settings on the document, and follows them as they change. */
export function AppearanceSync() {
  return (
    <>
      <ContrastAppearanceSync />
      <GlassAppearanceSync />
      <FontAppearanceSync />
    </>
  );
}

function ContrastAppearanceSync() {
  const appearanceContrast = useClientSettings((settings) => settings.appearanceContrast);
  const diffColorScheme = useClientSettings((settings) => settings.diffColorScheme);

  useEffect(() => {
    document.documentElement.dataset.diffColorScheme = diffColorScheme;
  }, [diffColorScheme]);

  const chatWidth = useClientSettings((settings) => settings.chatWidth);
  useEffect(() => {
    document.documentElement.dataset.chatWidth = chatWidth;
  }, [chatWidth]);

  const redesignEnabled = useClientSettings((settings) => settings.redesignEnabled);
  useEffect(() => {
    document.documentElement.toggleAttribute("data-redesign", redesignEnabled);
  }, [redesignEnabled]);

  useEffect(() => {
    applyAppearanceContrast(document.documentElement, appearanceContrast);
  }, [appearanceContrast]);

  return null;
}

function GlassAppearanceSync() {
  const glassOpacity = useClientSettings((settings) => settings.glassOpacity);

  useEffect(() => {
    const style = document.documentElement.style;
    style.setProperty("--glass-opacity", `${glassOpacity}%`);
    if (glassOpacity === 100) {
      style.setProperty("--glass-blur", "0px");
    } else {
      style.removeProperty("--glass-blur");
    }
  }, [glassOpacity]);

  return null;
}

function FontAppearanceSync() {
  const fontFamilySans = useClientSettings((settings) => settings.fontFamilySans);
  const fontFamilyCode = useClientSettings((settings) => settings.fontFamilyCode);
  const fontFamilyComposer = useClientSettings((settings) => settings.fontFamilyComposer);
  const fontSizeInterface = useClientSettings((settings) => settings.fontSizeInterface);
  const fontSizePrompt = useClientSettings((settings) => settings.fontSizePrompt);
  const fontSizeCode = useClientSettings((settings) => settings.fontSizeCode);
  const fontSmoothing = useClientSettings((settings) => settings.fontSmoothing);

  useEffect(() => {
    const panelMode = questPanelRole() !== null;
    document.documentElement.toggleAttribute("data-quest-panel", panelMode);
    applyAppearanceFontVariables(document.documentElement, {
      sans: fontFamilySans,
      code: fontFamilyCode,
      composer: fontFamilyComposer,
      sizeInterface: fontSizeInterface,
      sizePrompt: fontSizePrompt,
      sizeCode: fontSizeCode,
      smoothing: fontSmoothing,
    });
    if (panelMode) {
      const root = document.documentElement;
      root.style.fontSize = `${Number.parseFloat(root.style.fontSize) * 1.25}px`;
      for (const variable of ["--font-size-prompt", "--font-size-code", "--diffs-font-size"]) {
        root.style.setProperty(
          variable,
          `${Number.parseFloat(root.style.getPropertyValue(variable)) * 1.25}px`,
        );
      }
    }
  }, [
    fontFamilyCode,
    fontFamilyComposer,
    fontFamilySans,
    fontSizeCode,
    fontSizeInterface,
    fontSizePrompt,
    fontSmoothing,
  ]);

  return null;
}
