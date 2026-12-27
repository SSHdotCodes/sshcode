import type { WrappedReport } from "@t3tools/client-runtime/wrapped/report";

import {
  LOOKS,
  type Look,
  type View,
  wrappedClimbers,
  yearView,
  type WrappedClimber,
  type WrappedSlide,
} from "@t3tools/client-runtime/wrapped/story";
import { digitStencil, LAND, mixLook, mixView, YearScene, type Stencil } from "./yearScene";

const between = (value: number) => Math.min(1, Math.max(0, value));
const glide = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const settle = (t: number) => 1 - (1 - t) ** 3;
/** Once the camera stands, stars and clouds need no more than this. */
const CALM_FRAME_MS = 50;
const LOOK_MS = 2200;
/** The mountains may stand before this much of a number. */
const MOST_HIDDEN = 0.24;

export function yearSceneOf(report: WrappedReport, climbers = wrappedClimbers(report)) {
  const scene = new YearScene(report.daily, report.hours);
  scene.setLanterns(report.peak?.agents ?? 0);
  scene.setSummits(climbers.map((climber) => climber.summit));
  scene.flagDay = Math.max(
    0,
    report.daily.findIndex((day) => day.date === report.busiest?.date),
  );
  return scene;
}

/** Moves the camera, the light and the numbers from slide to slide on one canvas. */
export class YearPlayer {
  /** How many of the screen's pixels one of the picture's takes. */
  pixel = 3;
  private land = LAND;
  private readonly scene: YearScene;
  private readonly context: CanvasRenderingContext2D | null;
  private image: ImageData | null = null;
  private slide: WrappedSlide;
  private from: { look: Look; view: View; orb: WrappedSlide["orb"] };
  private now: { look: Look; view: View };
  private since = 0;
  private drawnAt = 0;
  private request = 0;
  private stencils = new Map<string, Stencil | null>();
  /** The slide's number and how it stands, worked out once for each size of the picture. */
  private placed: { key: string; size: number; x: number; foot: number; rise: number } | null =
    null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly report: WrappedReport,
    first: WrappedSlide,
    private readonly font: string,
    /** Without motion every slide is simply there. */
    private readonly still: boolean,
    climbers?: ReadonlyArray<WrappedClimber>,
  ) {
    this.scene = yearSceneOf(report, climbers);
    this.context = canvas.getContext("2d");
    this.slide = first;
    this.now = {
      look: LOOKS[first.look],
      view: { ...first.view, day: first.view.day - 3, orbY: 0.95, digits: 0 },
    };
    this.from = { ...this.now, orb: first.orb };
    this.since = performance.now();
  }

  resize(width: number, height: number) {
    this.pixel = Math.max(2, Math.round(height / 250));
    const across = Math.max(1, Math.ceil(width / this.pixel));
    const down = Math.max(1, Math.ceil(height / this.pixel));
    if (across === this.scene.width && down === this.scene.height) return;
    this.canvas.width = across;
    this.canvas.height = down;
    this.canvas.style.width = `${across * this.pixel}px`;
    this.canvas.style.height = `${down * this.pixel}px`;
    this.scene.resize(across, down);
    this.image = new ImageData(this.scene.pixels, across, down);
    this.stencils.clear();
    this.placed = null;
    this.drawnAt = 0;
  }

  /** Moves the land up when the words that stand on it need more room. */
  setLand(land: number) {
    this.land = land;
    if (this.drawnAt === 0 || this.still) this.scene.land = land;
    this.placed = null;
    this.drawnAt = 0;
  }

  /** The words in the sky: no stars behind them, and the number stands under them. */
  setQuiet(box: { left: number; top: number; right: number; bottom: number } | null) {
    const { pixel } = this;
    this.scene.quiet =
      box === null
        ? [0, 0, 0, 0]
        : [
            box.left / pixel - 4,
            box.top / pixel - 2,
            box.right / pixel + 4,
            box.bottom / pixel + 2,
          ];
    this.placed = null;
  }

  show(slide: WrappedSlide) {
    if (slide === this.slide) return;
    this.from = { look: this.now.look, view: this.now.view, orb: this.slide.orb };
    this.slide = slide;
    this.since = performance.now();
  }

  start() {
    const frame = (time: number) => {
      this.request = requestAnimationFrame(frame);
      const moving = !this.still && time - this.since < this.slide.moveMs + 1500;
      if (this.drawnAt > 0 && !moving) {
        if (this.still && this.drawnAt >= this.since) return;
        if (time - this.drawnAt < CALM_FRAME_MS) return;
      }
      this.draw(time);
    };
    this.request = requestAnimationFrame(frame);
  }

  stop() {
    cancelAnimationFrame(this.request);
  }

  private stencil(text: string, size: number) {
    const key = `${size} ${text}`;
    let stencil = this.stencils.get(key);
    if (stencil === undefined) {
      stencil = digitStencil(text, size, this.font);
      if (this.stencils.size > 40) this.stencils.clear();
      this.stencils.set(key, stencil);
    }
    return stencil;
  }

  /** Sizes the number to the picture, and keeps the mountains from hiding much of it. */
  private place(slide: WrappedSlide, target: View) {
    const { scene } = this;
    const key = `${slide.id} ${slide.digits} ${this.land}`;
    if (this.placed?.key === key) return this.placed;
    const open = (scene.height * this.land) / LAND;
    /** The words over the number keep their line. */
    const under = scene.quiet[3] + 3;
    let size = Math.round(open * slide.size);
    const full = this.stencil(slide.digits, size);
    if (full !== null) {
      const room = Math.max(12, open * slide.foot - under);
      const share = Math.min(1, (scene.width * 0.84) / full.width, room / full.height);
      size = Math.floor(size * share);
    }
    const stencil = this.stencil(slide.digits, size);
    const x = (1 - (stencil?.width ?? 0) / scene.width) / 2;
    let { foot } = slide;
    let { rise } = target;
    if (stencil !== null) {
      const highest = (under + stencil.height) / open;
      const now = scene.land;
      scene.land = this.land;
      const tooMuch = () => scene.hidden(stencil, x, foot, { ...target, rise }) > MOST_HIDDEN;
      while (tooMuch() && foot > highest) foot -= 0.02;
      for (let step = 0; step < 8 && tooMuch(); step++) rise *= 0.88;
      scene.land = now;
    }
    return (this.placed = { key, size, x, foot, rise });
  }

  private draw(time: number) {
    const { scene, slide, from, image, context } = this;
    if (image === null || context === null) return;
    const passed = this.still ? Number.POSITIVE_INFINITY : Math.max(0, time - this.since);
    this.drawnAt = Math.max(time, this.since);
    const wanted =
      slide.id === "end" ? yearView(slide.view, this.report.daily.length, scene.width) : slide.view;
    const place = slide.digits === "" ? null : this.place(slide, wanted);
    const target = place === null ? wanted : { ...wanted, rise: place.rise };
    // The land follows softly, as the words of the next slide may need more or less of it.
    scene.land += (this.land - scene.land) * (this.still ? 1 : 0.12);
    const move = between(passed / slide.moveMs);
    const view = { ...mixView(from.view, target, glide(move)) };
    if (from.orb !== slide.orb) {
      // The sun goes down before the moon comes up.
      const down = move < 0.4;
      const part = down ? glide(move / 0.4) : settle((move - 0.4) / 0.6);
      view.orbX = down ? from.view.orbX : target.orbX;
      view.orbY = down
        ? from.view.orbY + (1 - from.view.orbY) * part
        : 1 + (target.orbY - 1) * part;
      view.orbSize = down ? from.view.orbSize : target.orbSize;
    }
    // The old number leaves first; the next one is there before the camera has stopped.
    const leave = between(1 - passed / 350);
    view.digits = slide.digits === "" ? 0 : between((passed - 700) / 900) * target.digits;
    view.flag = Math.max(
      target.flag * settle(between((passed - 2300) / 700)),
      from.view.flag * leave,
    );
    view.lanterns = Math.max(
      target.lanterns * settle(between((passed - 1200) / 3200)),
      from.view.lanterns * leave,
    );
    const look = mixLook(from.look, LOOKS[slide.look], settle(between(passed / LOOK_MS)));
    this.now = { look, view };

    if (place === null) scene.setDigits(null, 0, 0);
    else {
      const counted =
        slide.count === undefined || passed > 3200
          ? slide.digits
          : Math.round(slide.count * settle(between((passed - 700) / 2400))).toLocaleString(
              "en-US",
            );
      scene.setDigits(this.stencil(counted, place.size), place.x, place.foot);
    }
    scene.draw(look, view, this.still ? 0 : time);
    context.putImageData(image, 0, 0);
  }
}
