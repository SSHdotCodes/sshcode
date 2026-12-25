import { registerCustomTheme, resolveTheme } from "@pierre/diffs";

const LIGHT_CODE_THEME = "sshcode-light";

/** Pierre's colour for `=>`, `=` and `&&` has a contrast of 2:1 on white, this one of 5:1. */
const OPERATOR = { pale: "#08c0ef", readable: "#067a98" };

const isPale = (color: string | null | undefined) => color?.toLowerCase() === OPERATOR.pale;

/** Each loader names its highlighter: the diff workers ask before any highlighter is running. */
async function loadForHighlights() {
  const { zed } = await resolveTheme("pierre-light", "highlights");
  if (zed === undefined) throw new Error("Pierre's light theme has no colours for Highlights.");
  return {
    ...zed,
    name: LIGHT_CODE_THEME,
    style: {
      ...zed.style,
      syntax: Object.fromEntries(
        Object.entries(zed.style.syntax ?? {}).map(([token, style]) => [
          token,
          typeof style === "object" && isPale(style.color)
            ? { ...style, color: OPERATOR.readable }
            : style,
        ]),
      ),
    },
  };
}

async function loadForShiki() {
  const { textmate } = await resolveTheme("pierre-light", "shiki-js");
  if (textmate === undefined) throw new Error("Pierre's light theme has no colours for Shiki.");
  return {
    ...textmate,
    name: LIGHT_CODE_THEME,
    settings: textmate.settings.map((rule) =>
      isPale(rule.settings.foreground)
        ? { ...rule, settings: { ...rule.settings, foreground: OPERATOR.readable } }
        : rule,
    ),
  };
}

/** Makes the light code theme known to the highlighter, and returns its name. */
export function registerLightCodeTheme(): typeof LIGHT_CODE_THEME {
  registerCustomTheme(LIGHT_CODE_THEME, loadForHighlights, "zed");
  registerCustomTheme(LIGHT_CODE_THEME, loadForShiki, "textmate");
  return LIGHT_CODE_THEME;
}
