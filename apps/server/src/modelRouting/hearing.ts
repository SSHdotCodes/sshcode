/**
 * Which models hear audio, and which subagent briefs need one that does. Auto picked by the words
 * alone, so "listen to these takes" could go to a model that can only read the file names.
 */
import type { ServerProvider } from "@t3tools/contracts";
import { modelRankingFamily } from "@t3tools/shared/modelRankings";

type Model = ServerProvider["models"][number];

/**
 * Whether a model hears audio and watches video from files, attached or not. Checked on a real
 * run: Antigravity's file reader hands Gemini the audio or video itself (Gemini 4 Neon,
 * 2026-11-28). Other routes stay unmarked until one is checked the same way.
 */
export const readsAudioVideoFiles = (driver: ServerProvider["driver"], family: string): boolean =>
  driver === "antigravity" && family.startsWith("gemini");

/** "clips" takes attached audio only; "files" also plays video and files a brief only names. */
export type Hearing = "clips" | "files";

export const canHear = (provider: ServerProvider, model: Model, need: Hearing): boolean =>
  readsAudioVideoFiles(provider.driver, modelRankingFamily(model, provider)) ||
  (need === "clips" && provider.driver === "codex" && model.capabilities?.audioInput === true);

const CLIP = /\.(?:mp3|wav|m4a|ogg)$/i;
const SOUND = /\.(?:mp3|wav|m4a|ogg|opus|flac|aac|aiff?)$/i;
const MEDIA = /\.(?:mp3|wav|m4a|ogg|opus|flac|aac|aiff?|mp4|mov|m4v|mkv|webm)\b/i;
/** "Listen to the mix", but not "you can't hear it" or "don't listen for hiss". */
const LISTENS =
  /(?<!\b(?:not|never|cannot|without|no\s+need\s+to|(?:ca|wo|do|does)n['’]t)\s+(?:[\w'’-]+\s+){0,2})\b(?:listen(?:ing)?(?!\s+on\b)|hear|transcribe)\b/i;

/** "Transcribe clip.wav": being told to hear a named file counts for any job, builds too. */
const HEARS_FILE = new RegExp(`${LISTENS.source}\\s+(?:[^\\s.]+\\s+){0,4}\\S*${MEDIA.source}`, "i");

/**
 * What hearing a brief needs, if any. A build job often only comes with sound to put in, or says
 * who listens to the result, so there it takes attached media or a named file it must hear. A
 * video alone never counts: it is often just a screen recording.
 */
export function hearingNeeded(brief: {
  readonly task: string;
  readonly role?: string | undefined;
  readonly attachments?: ReadonlyArray<string> | undefined;
}): Hearing | undefined {
  const files = brief.attachments ?? [];
  const media = files.filter((file) => MEDIA.test(file));
  const builds =
    brief.role === "implementation" ||
    brief.role === "design" ||
    brief.role === "test" ||
    brief.role === "code" ||
    brief.role === "ui";
  const listens = LISTENS.test(brief.task.slice(0, 1_500));
  if (!listens && (builds || !media.some((file) => SOUND.test(file)))) return undefined;
  if (media.length === 0)
    return (builds ? HEARS_FILE : MEDIA).test(brief.task) ? "files" : undefined;
  return media.every((file) => CLIP.test(file)) ? "clips" : "files";
}
