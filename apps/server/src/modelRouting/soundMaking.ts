/**
 * Which briefs are for making a sound, and which providers can. Codex got a sound generator on
 * 2026-12-23 (its Sound plugin). Auto picked by the words alone, so "generate the sound of rain"
 * could go to a model with nothing to make it with.
 */
import type { ServerProvider } from "@t3tools/contracts";

/** Codex lists the plugin's skill as "audiogen:generate-audio". */
const canMakeSound = (provider: ServerProvider): boolean =>
  provider.skills.some(({ name, enabled }) => enabled && /(?:^|:)generate-audio$/.test(name));

const NAMES_TOOL = /\bgenerate-audio\b|\baudiogen\b|\bsound plugin\b/i;
/** Another way to make it was chosen already, which any model can use. */
const OTHER_WAY =
  /\b(?:eleven\s?labs|suno|udio|lyria|web audio|tone\.js|synthesi[sz]e|oscillator|ffmpeg|script)\b/i;
const VERB = /(?:generate|make|create|produce|compose|record)/;
const SOUND =
  /(?:sounds?\s+(?:effects?|of|for)|sounds|sfx|soundtracks?|soundscapes?|music|jingles?|chimes?|ambience|voice-?overs?|narration|audio\s+clips?)(?!\s+(?:player|app|library|page|button|icon|settings?|toggle|api|component|controls?|video|like)\b)/;
/** The thing being built, when that is not the sound: "make a game with sound effects". */
const BUILDS =
  /(?:apps?|games?|sites?|websites?|pages?|components?|videos?|animations?|scenes?|worlds?|demos?|tools?|features?|players?|it)/;
const MAKES = new RegExp(
  `\\b${VERB.source}\\s+(?:(?!${BUILDS.source}\\b)[^\\s.!?]+\\s+){0,6}?${SOUND.source}`,
  "i",
);

/** Whether making a sound is what the brief is for, by its opening. */
export const makesSound = (brief: string): boolean => {
  const opening = brief.slice(0, 600);
  return NAMES_TOOL.test(opening) || (MAKES.test(opening.slice(0, 300)) && !OTHER_WAY.test(brief));
};

/** The providers to choose from: for making a sound, those that can, while there are any. */
export const forSoundMaking = (
  brief: string,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> => {
  if (!makesSound(brief)) return providers;
  const able = providers.filter(canMakeSound);
  return able.length > 0 ? able : providers;
};
