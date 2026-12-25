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
  /(?:sounds?\s+(?:effects?|of|for)|sounds|sfx|soundtracks?|soundscapes?|music|jingles?|chimes?|ambience|voice-?overs?|narration|audio\s+clips?)(?!\s+(?:player|app|library|page|button|icon|settings?|toggle|api|component|controls?|video|like|volume|sliders?|modules?|tables?|licen[cs]es?|quieter|louder|softer|shorter|longer|plays?|works?|stops?)\b)/;
/** The thing being built, when that is not the sound: "make a game with sound effects". */
const BUILDS =
  /(?:apps?|games?|sites?|websites?|pages?|components?|videos?|animations?|scenes?|worlds?|demos?|tools?|features?|players?|it|tests?|lists?|reports?|branch(?:es)?|prs?|captions?|subtitles?|migrations?)/;
/** What the verb is about ended before the sound: "make sure the text sounds human". */
const ENDS =
  /(?:sure|for|from|in|on|to|with|that|which|where|when|how|if|so|an?|the|this|these|my|our|its)/;
const MAKES = new RegExp(
  `\\b${VERB.source}\\s+(?:(?:me|us)\\s+)?(?:(?:an?|the|this|these|my|our)\\s+)?(?:(?!(?:${BUILDS.source}|${ENDS.source})\\b)[^\\s.!?]+\\s+){0,5}?${SOUND.source}`,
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
