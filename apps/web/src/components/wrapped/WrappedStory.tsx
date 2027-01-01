import type { WrappedReport } from "@t3tools/client-runtime/wrapped/report";
import { harnessMascotForModel } from "@t3tools/shared/harnessMascots";
import { CopyIcon, DownloadIcon, PauseIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { downloadBlob } from "~/lib/environmentDownload";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { HarnessMascot } from "../HarnessMascot";
import { toastManager } from "../ui/toast";
import { wrappedPicture } from "./wrappedPicture";
import {
  wholeNumber,
  wrappedTitle,
  wrappedHours,
  wrappedClimbers,
  wrappedSlides,
  wrappedTotals,
  type WrappedClimber,
  type WrappedSlide,
} from "@t3tools/client-runtime/wrapped/story";
import { YearPlayer } from "./yearPlayer";
import { LAND, SUMMIT_RISE } from "./yearScene";

/** The words grow with the window, as the picture does. */
const SIZES = {
  above: { fontSize: "clamp(18px, 2.6vh, 28px)" },
  below: { fontSize: "clamp(16px, 2.35vh, 24px)" },
  note: { fontSize: "clamp(13px, 1.8vh, 16px)" },
  total: { fontSize: "clamp(20px, 3.4vh, 34px)" },
};
const CLIMBER_SIZE = 72;
/** What the names under the summits take, and what lies under the words. */
const CLIMBER_NAME_ROOM = 58;
const WORDS_FOOT = 48;
const wordsArrive = (delay: number): KeyframeAnimationOptions => ({
  duration: 700,
  delay,
  fill: "backwards",
  easing: "cubic-bezier(.2,.8,.2,1)",
});
const WORDS = [
  { opacity: 0, transform: "translateY(6px)" },
  { opacity: 1, transform: "none" },
];
const LANDING = [
  { opacity: 0, transform: "translateY(-22px)" },
  { opacity: 1, transform: "none" },
];
/** Plays once when an element comes in, `delay` later, and not at all without motion. */
function useArrival(ref: React.RefObject<HTMLElement | null>, frames: Keyframe[], delay: number) {
  const still = useMediaQuery("(prefers-reduced-motion: reduce)");
  useEffect(() => {
    if (still) return;
    const arriving = ref.current?.animate(frames, wordsArrive(delay));
    return () => arriving?.cancel();
  }, [ref, frames, delay, still]);
}
/** The app's own font: the numbers in the landscape are cut from it. */
const appFont = () => getComputedStyle(document.body).fontFamily || "sans-serif";

function Climber({
  climber,
  place,
  still,
  land,
}: {
  climber: WrappedClimber;
  place: number;
  still: boolean;
  land: number;
}) {
  const pet = harnessMascotForModel(climber.model);
  const [program, agent] = climber.provider.split(":");
  const body = useRef<HTMLDivElement>(null);
  const name = useRef<HTMLDivElement>(null);
  // Its mountain is there first.
  useArrival(body, LANDING, 1900 + place * 140);
  useArrival(name, WORDS, 1700 + place * 140);
  return (
    <div className="absolute inset-y-0 w-0" style={{ left: `${climber.summit.x * 100}%` }}>
      <div
        ref={body}
        className="absolute"
        style={{
          left: -CLIMBER_SIZE / 2,
          top: `calc(${land * (1 - climber.summit.height * SUMMIT_RISE) * 100}% - ${CLIMBER_SIZE - 9}px)`,
        }}
      >
        <HarnessMascot
          driver={pet?.driver ?? program}
          agentId={pet === null ? agent : pet.agentId}
          state="done"
          size={CLIMBER_SIZE}
          still={still}
        />
      </div>
      <div
        ref={name}
        className="absolute w-48 -translate-x-1/2 text-center text-sm text-year-moon tabular-nums"
        style={{ top: `calc(${land * 100}% + 10px)`, maxWidth: `${climber.labelWidth * 100}vw` }}
      >
        <div className="truncate text-base font-semibold text-year-light sm:text-lg">
          {climber.name}
        </div>
        {wholeNumber(climber.turns)}
      </div>
    </div>
  );
}

function Total({ label, value, place }: { label: string; value: string; place: number }) {
  const total = useRef<HTMLDivElement>(null);
  useArrival(total, WORDS, 1100 + place * 110);
  return (
    <div ref={total} className="flex flex-col-reverse">
      <dt className="text-sm text-year-soft">{label}</dt>
      <dd
        style={SIZES.total}
        className="leading-tight font-semibold tracking-tight text-year-light tabular-nums"
      >
        {value}
      </dd>
    </div>
  );
}

function PictureButtons({ report, onAgain }: { report: WrappedReport; onAgain: () => void }) {
  const [busy, setBusy] = useState(false);
  const canCopy =
    typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";
  const run = async (title: string, work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
      toastManager.add({ type: "success", title });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "The picture could not be made",
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setBusy(false);
    }
  };
  const picture = () => wrappedPicture(report, appFont());
  const button =
    "pointer-events-auto inline-flex h-9 items-center gap-2 rounded-md px-3.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-year-light disabled:opacity-60";
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {canCopy ? (
        <button
          type="button"
          disabled={busy}
          className={cn(button, "bg-year-light text-year-deep hover:bg-white")}
          onClick={() =>
            // The write starts in the click; the picture may be ready a moment later.
            void run("Picture copied", () =>
              navigator.clipboard.write([new ClipboardItem({ "image/png": picture() })]),
            )
          }
        >
          <CopyIcon className="size-4" /> Copy picture
        </button>
      ) : null}
      <button
        type="button"
        disabled={busy}
        className={cn(button, "bg-white/12 text-year-light hover:bg-white/20")}
        onClick={() =>
          void run("Download started", async () =>
            downloadBlob(await picture(), `sshcode-${report.year}.png`),
          )
        }
      >
        <DownloadIcon className="size-4" /> Save picture
      </button>
      <button
        type="button"
        className={cn(button, "bg-white/12 text-year-light hover:bg-white/20")}
        onClick={onAgain}
      >
        <RotateCcwIcon className="size-4" /> Watch again
      </button>
    </div>
  );
}

function Words({ slide, still }: { slide: WrappedSlide; still: boolean }) {
  const below = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (still) return;
    const arriving = below.current?.animate(WORDS, wordsArrive(900));
    return () => arriving?.cancel();
  }, [slide, still]);
  return (
    <div ref={below} className="flex flex-col gap-1">
      <p className="leading-snug font-medium text-balance" style={SIZES.below}>
        {slide.below}
      </p>
      {slide.note ? (
        <p className="text-year-quiet" style={SIZES.note}>
          {slide.note}
        </p>
      ) : null}
    </div>
  );
}

/** The year as a walk along its mountains. Runs by itself; a click, a key or a tap turns the page. */
export function WrappedStory({
  report,
  notice,
  onClose,
}: {
  readonly report: WrappedReport;
  /** Said on the first slide: a computer whose year is not in here. */
  readonly notice?: string | undefined;
  readonly onClose: () => void;
}) {
  const still = useMediaQuery("(prefers-reduced-motion: reduce)");
  const narrow = useMediaQuery("(max-width: 700px)");
  const slides = useMemo(() => wrappedSlides(report), [report]);
  const climbers = useMemo(() => wrappedClimbers(report, narrow ? 3 : 5), [report, narrow]);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [land, setLand] = useState(LAND);
  const at = Math.min(index, slides.length - 1);
  const slide = slides[at]!;
  const last = at === slides.length - 1;

  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const above = useRef<HTMLSpanElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLSpanElement>(null);
  const player = useRef<YearPlayer | null>(null);

  const go = (next: number) => setIndex(Math.max(0, Math.min(slides.length - 1, next)));
  const quiet = useEffectEvent(() => {
    const words = above.current?.getBoundingClientRect() ?? null;
    player.current?.setQuiet(words);
  });
  const current = useEffectEvent(() => slide);
  const names = slide.id === "models" ? CLIMBER_NAME_ROOM : 0;
  const makeRoom = useEffectEvent(() => {
    const whole = root.current?.clientHeight ?? 0;
    const words = foot.current?.offsetHeight ?? 0;
    if (whole === 0) return;
    const next = Math.min(LAND, Math.max(0.4, 1 - (words + names + WORDS_FOOT) / whole));
    setLand(next);
    player.current?.setLand(next);
  });

  useEffect(() => {
    const picture = canvas.current;
    const frame = root.current;
    if (picture === null || frame === null) return;
    let ended = false;
    let playing: YearPlayer | null = null;
    const fit = () => {
      playing?.resize(frame.clientWidth, frame.clientHeight);
      makeRoom();
      quiet();
    };
    const font = appFont();
    // Numbers drawn before their font is here would stay in the wrong one.
    void document.fonts
      .load(`700 90px ${font}`)
      .catch(() => [])
      .then(() => {
        if (ended) return;
        playing = new YearPlayer(picture, report, current(), font, still, climbers);
        player.current = playing;
        fit();
        playing.start();
      });
    const words = foot.current;
    const unwatch = observeResize(words === null ? frame : [frame, words], fit);
    return () => {
      ended = true;
      unwatch();
      playing?.stop();
      player.current = null;
    };
  }, [report, still, climbers]);

  useEffect(() => {
    player.current?.show(slide);
    makeRoom();
    quiet();
    if (still) return;
    const arriving = above.current?.animate(WORDS, wordsArrive(250));
    return () => arriving?.cancel();
  }, [slide, still]);

  const turn = useEffectEvent(() => go(at + 1));
  const plays = !still && !paused && !last;
  useEffect(() => {
    const bar = fill.current;
    if (bar === null) return;
    if (still || last) {
      bar.style.transform = "none";
      return;
    }
    const running = bar.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
      duration: slide.stayMs,
      fill: "both",
    });
    running.pause();
    running.onfinish = () => turn();
    return () => running.cancel();
  }, [slide, still, last]);
  useEffect(() => {
    const apply = () => {
      for (const running of fill.current?.getAnimations() ?? []) {
        if (plays && !document.hidden) running.play();
        else running.pause();
      }
    };
    apply();
    document.addEventListener("visibilitychange", apply);
    return () => document.removeEventListener("visibilitychange", apply);
  }, [plays, slide]);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") onClose();
    else if (event.key === "ArrowRight") go(at + 1);
    else if (event.key === "ArrowLeft") go(at - 1);
    else if (event.key === " " && !(event.target instanceof HTMLButtonElement))
      setPaused((value) => !value);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", listen, true);
    root.current?.focus();
    return () => window.removeEventListener("keydown", listen, true);
  }, []);

  const ink = slide.look === "day" ? "#1f3038" : "#fff1d6";
  return createPortal(
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={wrappedTitle(report.year)}
      tabIndex={-1}
      className="fixed inset-0 z-50 overflow-hidden bg-year-night text-year-word outline-none select-none"
      style={{ "--year-sky": ink } as React.CSSProperties}
    >
      <canvas
        ref={canvas}
        aria-hidden="true"
        className="absolute inset-0 [image-rendering:pixelated]"
      />
      <div className="drag-region absolute inset-x-0 top-0 h-10" />
      <button
        type="button"
        aria-label="Back"
        className="absolute top-10 bottom-0 left-0 w-[30%] cursor-w-resize outline-none"
        onClick={() => go(at - 1)}
      />
      <button
        type="button"
        aria-label="Next"
        className="absolute top-10 right-0 bottom-0 w-[70%] cursor-e-resize outline-none"
        onClick={() => go(at + 1)}
      />

      <div className="pointer-events-none absolute inset-0">
        {slide.id === "messages" ? (
          <div
            aria-hidden="true"
            className="absolute inset-x-0 top-[max(calc(9.5%_-_28px),22px)] text-xs text-year-moon"
          >
            {wrappedHours.map((hour, mark) => (
              <span
                key={`${hour}-${mark < 2}`}
                className="absolute -translate-x-1/2 whitespace-nowrap"
                style={{ left: `${4 + mark * 23}%` }}
              >
                {hour}
              </span>
            ))}
          </div>
        ) : null}
        <div className="absolute inset-x-0 top-[max(9.5%,46px)] text-center" aria-live="polite">
          <span
            ref={above}
            style={SIZES.above}
            className="inline-block font-medium text-year-sky transition-colors duration-700"
          >
            {slide.above}
          </span>
          <span className="sr-only"> {slide.digits}</span>
        </div>
        {slide.id === "models"
          ? climbers.map((climber, place) => (
              <Climber
                key={climber.name}
                climber={climber}
                place={place}
                still={still}
                land={land}
              />
            ))
          : null}
        <div
          ref={foot}
          className="absolute inset-x-0 bottom-9 flex flex-col items-center gap-3 px-6 text-center"
        >
          {last ? (
            <>
              <dl className="grid w-full max-w-5xl grid-cols-3 gap-x-4 gap-y-2 sm:flex sm:justify-around">
                {wrappedTotals(report).map((total, place) => (
                  <Total key={total.label} {...total} place={place} />
                ))}
              </dl>
              <PictureButtons report={report} onAgain={() => go(0)} />
            </>
          ) : (
            <Words slide={at === 0 && notice ? { ...slide, note: notice } : slide} still={still} />
          )}
        </div>
      </div>

      <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 px-4 pb-1.5">
        <button
          type="button"
          aria-label={paused ? "Play" : "Pause"}
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded text-year-quiet outline-none hover:text-year-light focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-year-light",
            (still || last) && "invisible",
          )}
          onClick={() => setPaused((value) => !value)}
        >
          {paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
        </button>
        {slides.map((one, place) => (
          <button
            key={one.id}
            type="button"
            aria-label={`Go to ${one.above}`}
            aria-current={place === at ? "step" : undefined}
            className="group h-6 min-w-0 flex-1 outline-none"
            onClick={() => go(place)}
          >
            <span className="block h-[3px] overflow-hidden bg-year-light/20 group-hover:bg-year-light/40 group-focus-visible:ring-2 group-focus-visible:ring-inset group-focus-visible:ring-year-light">
              {place <= at ? (
                <span
                  ref={place === at ? fill : undefined}
                  className="block h-full origin-left bg-year-light"
                />
              ) : null}
            </span>
          </button>
        ))}
        <span className="w-6 shrink-0" />
      </div>
      <button
        type="button"
        aria-label="Close"
        className="absolute top-3 right-4 flex size-8 items-center justify-center rounded-md text-year-sky opacity-70 outline-none [-webkit-app-region:no-drag] hover:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-year-sky"
        onClick={onClose}
      >
        <XIcon className="size-5" />
      </button>
    </div>,
    document.body,
  );
}
