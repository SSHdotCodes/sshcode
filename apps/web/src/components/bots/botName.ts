import type { Bot } from "@t3tools/contracts";
import type { usePrivacyLabel } from "../../hooks/usePrivacyMode";

/** For bot views and menus only. The editor always starts with the saved name. */
export function displayBot(bot: Bot, label: ReturnType<typeof usePrivacyLabel>): Bot {
  const name = label("Bot", bot.id, bot.name);
  return name === bot.name ? bot : { ...bot, name };
}
