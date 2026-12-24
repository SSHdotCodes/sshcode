import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hearingNeeded, readsAudioVideoFiles } from "./hearing.ts";

describe("hearingNeeded", () => {
  const needed = (task: string, role?: string, attachments?: ReadonlyArray<string>) =>
    hearingNeeded({ task, role, attachments });

  it("is a brief that asks to listen, or a review that comes with sound", () => {
    expect(needed("Listen to these takes and pick the best", "review", ["a.mp3", "b.wav"])).toBe(
      "clips",
    );
    expect(needed("Rate the mix", "review", ["/tmp/mix.m4a", "/tmp/notes.md"])).toBe("clips");
    expect(needed("Transcribe this", undefined, ["call.mp3"])).toBe("clips");
  });

  it("needs a model that opens files for video, other formats and files only named", () => {
    expect(needed("Listen to the final cut", "review", ["ep4.mp4"])).toBe("files");
    expect(needed("Listen to the final cut", "review", ["score.flac"])).toBe("files");
    expect(needed("Listen to /work/ep4/final.mp4 and review the sound", "review")).toBe("files");
  });

  it("is not a build job that comes with sound or only names some", () => {
    expect(
      needed("Play this chime when a run ends", "implementation", ["chime.mp3"]),
    ).toBeUndefined();
    expect(needed("Play this chime when a run ends", "code", ["chime.mp3"])).toBeUndefined();
    expect(needed("Render out.mp4. Another subagent will listen to it.", "ui")).toBeUndefined();
    expect(
      needed("Render out.mp4. Another subagent will listen to it.", "implementation"),
    ).toBeUndefined();
    expect(
      needed("Match the hits by ear: listen and place each one", "implementation", ["hits.wav"]),
    ).toBe("clips");
  });

  it("is a build job told to hear a file it names", () => {
    for (const role of ["code", "ui", "implementation"]) {
      expect(needed("Transcribe clip.wav and implement subtitles", role)).toBe("files");
      expect(needed("Add captions. Listen to the file /work/ep4/final.mp4 first.", role)).toBe(
        "files",
      );
      expect(needed("Build the player. Don't listen to demo.mp3.", role)).toBeUndefined();
    }
  });

  it("is not a screen recording, a server that listens, or being told not to", () => {
    expect(needed("Find the jitter in this recording", "review", ["jitter.mov"])).toBeUndefined();
    expect(needed("The server must listen on 8080; demo.mp4 shows it", "review")).toBeUndefined();
    expect(
      needed("You can't hear audio, so judge out.mp4 by its frames", "review"),
    ).toBeUndefined();
    expect(needed("Review the audio player component", "review", ["Player.tsx"])).toBeUndefined();
  });
});

it("only Gemini on Antigravity opens audio and video files", () => {
  expect(readsAudioVideoFiles(ProviderDriverKind.make("antigravity"), "gemini:neon")).toBe(true);
  // Another maker's model on the same harness, and Gemini on a route nobody has checked.
  expect(readsAudioVideoFiles(ProviderDriverKind.make("antigravity"), "claude:opus")).toBe(false);
  expect(readsAudioVideoFiles(ProviderDriverKind.make("opencode"), "gemini:neon")).toBe(false);
});
