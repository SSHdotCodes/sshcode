import type { WrappedReport } from "@t3tools/client-runtime/wrapped/report";

import { yearSceneOf } from "./yearPlayer";
import {
  LOOKS,
  wrappedPictureTitle,
  wrappedSlides,
  wrappedTotals,
  yearView,
} from "@t3tools/client-runtime/wrapped/story";
import { digitStencil } from "./yearScene";

const ACROSS = 400;
const DOWN = 225;
const PIXEL = 4;

/** The whole year on one picture to share: totals only, no project, chat or computer names. */
export async function wrappedPicture(report: WrappedReport, font: string): Promise<Blob> {
  const end = wrappedSlides(report).at(-1);
  const canvas = document.createElement("canvas");
  canvas.width = ACROSS * PIXEL;
  canvas.height = DOWN * PIXEL;
  const context = canvas.getContext("2d");
  if (end === undefined || context === null) throw new Error("This browser cannot draw pictures.");

  const scene = yearSceneOf(report);
  scene.resize(ACROSS, DOWN);
  const digits = digitStencil(end.digits, Math.round(DOWN * end.size), font);
  scene.setDigits(digits, (1 - (digits?.width ?? 0) / ACROSS) / 2, end.foot);
  scene.quiet = [140, 14, 260, 32];
  scene.draw(LOOKS[end.look], yearView(end.view, report.daily.length, ACROSS), 0);
  const small = document.createElement("canvas");
  small.width = ACROSS;
  small.height = DOWN;
  small.getContext("2d")?.putImageData(new ImageData(scene.pixels, ACROSS, DOWN), 0, 0);
  context.imageSmoothingEnabled = false;
  context.drawImage(small, 0, 0, canvas.width, canvas.height);

  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  context.fillStyle = "#fff1d6";
  context.font = `500 34px ${font}`;
  context.fillText(wrappedPictureTitle, canvas.width / 2, 104);
  const totals = wrappedTotals(report);
  const column = (canvas.width - 160) / totals.length;
  for (const [index, total] of totals.entries()) {
    const x = 80 + column * (index + 0.5);
    context.fillStyle = "#fff1d6";
    context.font = `600 46px ${font}`;
    context.fillText(total.value, x, 822);
    context.fillStyle = "#d9c3a4";
    context.font = `400 24px ${font}`;
    context.fillText(total.label, x, 858);
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) =>
        blob === null ? reject(new Error("The picture could not be made.")) : resolve(blob),
      "image/png",
    ),
  );
}
