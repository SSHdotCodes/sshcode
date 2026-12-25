import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { audioTime, MediaAudioPlayer } from "./MediaAudioPlayer";

const player = (props: { src: string | null; sourceFailed?: boolean }) =>
  renderToStaticMarkup(
    <MediaAudioPlayer
      {...props}
      label="Play Forest Rain"
      actionsSource={{ kind: "audio", name: "Forest Rain", src: props.src }}
    />,
  );

describe("MediaAudioPlayer", () => {
  it("names the recording once, without Codex's own Play", () => {
    const html = player({ src: "https://example.com/rain.wav" });
    expect(html).toContain('aria-label="Play Forest Rain"');
    expect(html).toContain(">Forest Rain<");
    expect(html).toContain("<audio");
  });

  it("says so in one row when the recording cannot be read", () => {
    const html = player({ src: null, sourceFailed: true });
    expect(html).toContain("Audio unavailable · Forest Rain");
    expect(html).toContain("Try again");
  });

  it("writes times as a clock", () => {
    expect([0, 4, 75.9, 3675, Number.NaN].map(audioTime)).toEqual([
      "0:00",
      "0:04",
      "1:15",
      "1:01:15",
      "0:00",
    ]);
  });
});
