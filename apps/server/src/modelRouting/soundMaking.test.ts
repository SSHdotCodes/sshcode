import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { forSoundMaking, makesSound } from "./soundMaking.ts";

describe("makesSound", () => {
  it("is a brief for a sound", () => {
    for (const brief of [
      "Generate the sound of steady rain in a forest.",
      "Make a short sound effect for when a run ends in my app.",
      "create 30 seconds of calm piano music",
      "Compose an original soundtrack for the trailer at /tmp/trailer.mp4",
      "Record a voiceover that says: the last train is now boarding",
      "Make me a set of soft UI sounds",
      "Generate intro and outro music for the podcast",
      "Create a few short, bright chimes in C major",
      "Does the sound plugin (skill generate-audio) work here?",
    ])
      expect(makesSound(brief), brief).toBe(true);
  });

  it("is not something that only has sound in it, or a sound made another way", () => {
    for (const brief of [
      "Make a 3D game with sound effects and a score board",
      "Make it sound natural and drop the filler",
      "Create a music player component with a volume slider",
      "Fix the crash when sounds overlap",
      "Generate a chime with ElevenLabs through the saved key",
      "Make sound effects with Tone.js for the keyboard",
      "Build the settings page",
      "Create a video with music and captions",
      "Rewrite the intro and make sure the text sounds human",
      "Make sure the notification sounds play only once per chat",
      "Make sure music keeps playing when the window is hidden",
      "Create unit tests for the sounds module",
      "Create a migration for the music table",
      "Create a branch and fix the music volume slider",
      "Create a PR that removes the unused sounds",
      "Generate a report of every place where sounds are played",
      "Generate captions from the narration",
      "Produce a list of music licences used in assets/",
      "Make the button sounds quieter",
      "Record how often sounds are cut off",
    ])
      expect(makesSound(brief), brief).toBe(false);
  });
});

it("keeps to providers with a sound generator, while there are any", () => {
  const provider = (instanceId: string, skills: ReadonlyArray<[string, boolean]> = []) =>
    ({
      instanceId,
      skills: skills.map(([name, enabled]) => ({ name, enabled, path: "/s" })),
    }) as unknown as ServerProvider;
  const claude = provider("claudeAgent");
  const codex = provider("codex", [["audiogen:generate-audio", true]]);
  const off = provider("codex_work", [["audiogen:generate-audio", false]]);
  const rain = "Generate the sound of rain.";
  expect(forSoundMaking(rain, [claude, codex, off])).toEqual([codex]);
  expect(forSoundMaking(rain, [claude, off])).toEqual([claude, off]);
  expect(forSoundMaking("Fix the build.", [claude, codex])).toEqual([claude, codex]);
});
