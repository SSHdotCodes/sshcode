import { auraTuning } from "@t3tools/shared/titleLook";
import {
  type AuraLook,
  auraBolts,
  auraCrackles,
  auraGlyphColumns,
  auraLook,
  auraRandom,
  auraSparks,
  type SessionAuraEffect,
} from "@t3tools/shared/sessionBoxes";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
} from "react";

import { appHasAttention, motionResumed, subscribeAppAttention } from "../../appAttention";
import "./sessionAura.css";

export type SessionAuraTone = "asking" | "working" | "failed" | "unread" | "quiet";

/**
 * Pauses every aura while nobody can be watching the window. Installed once, on the
 * first aura drawn.
 */
let pauseInstalled = false;
function installAuraPause() {
  if (pauseInstalled || typeof window === "undefined") return;
  pauseInstalled = true;
  const sync = () => {
    if (!appHasAttention()) document.documentElement.dataset.auraPaused = "";
    else {
      delete document.documentElement.dataset.auraPaused;
      motionResumed();
    }
  };
  subscribeAppAttention(sync);
  sync();
}

/**
 * Shared IntersectionObserver that pauses live aura animations once a row scrolls out of view.
 * Keeps a generous vertical margin so effects are already moving before a row enters sight.
 */
const offscreenObservers = new WeakMap<typeof IntersectionObserver, IntersectionObserver>();
function getOffscreenObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  let observer = offscreenObservers.get(IntersectionObserver);
  if (observer === undefined) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          if (entry.isIntersecting) {
            delete target.dataset.auraOffscreen;
            motionResumed();
          } else {
            target.dataset.auraOffscreen = "";
          }
        }
      },
      { rootMargin: "80px 0px" },
    );
    offscreenObservers.set(IntersectionObserver, observer);
  }
  return observer;
}

/**
 * Holds a moving decoration still while the window is hidden or in the background (`installed`)
 * and while it is scrolled off screen (`watched`), through `data-aura-paused` on the root and
 * `data-aura-offscreen` on the node. Shared by chat auras and the list's working glow.
 */
export function useAuraPause(
  ref: RefObject<HTMLElement | null>,
  installed: boolean,
  watched: boolean,
) {
  useEffect(() => {
    if (!installed) return;
    installAuraPause();
  }, [installed]);
  useEffect(() => {
    const node = ref.current;
    if (!watched || !node) return;
    const observer = getOffscreenObserver();
    if (!observer) return;
    observer.observe(node);
    return () => {
      observer.unobserve(node);
      delete node.dataset.auraOffscreen;
    };
  }, [ref, watched]);
}

/**
 * Resting auras only paint a still wash for "asking" and "unread" rows; every other resting row
 * is `display: none` in CSS, so skipping the DOM subtree avoids mounting dead nodes and
 * evaluating oklch/color-mix custom properties across idle rows during scroll.
 */
export function isSessionAuraRendered(presence: "rest" | "live", tone: SessionAuraTone): boolean {
  return presence === "live" || tone === "asking" || tone === "unread";
}

const vars = (values: Record<string, string | number>) => values as CSSProperties;

interface LayerProps {
  readonly density: number;
  readonly seed: string;
  readonly look: AuraLook;
}

function Lightning({ density, seed, look }: LayerProps) {
  const bolts = useMemo(() => auraBolts(seed), [seed]);
  const crackles = useMemo(
    () => auraCrackles(seed, look, Math.round(8 * density)),
    [seed, look, density],
  );
  return (
    <>
      {crackles.map((crackle, index) => (
        <svg
          key={`crackle-${index}`}
          data-aura="crackle"
          viewBox="0 0 100 54"
          preserveAspectRatio="none"
          style={vars({ "--d": `${-crackle.delay}s` })}
        >
          <path d={crackle.path} />
        </svg>
      ))}
      {bolts.map((bolt, index) => (
        <span
          key={`flash-${index}`}
          data-aura="flash"
          style={vars({ "--x": `${bolt.x}%`, "--d": `${bolt.delay}s` })}
        />
      ))}
      {bolts.map((bolt, index) => (
        <svg
          key={`bolt-${index}`}
          data-aura="bolt"
          viewBox="0 0 100 54"
          preserveAspectRatio="none"
          style={vars({ "--d": `${bolt.delay}s` })}
        >
          {(["haze", "glow", "core", "hot"] as const).map((layer) => (
            <g key={layer} data-aura={`bolt-${layer}`}>
              <path d={bolt.path} />
              {bolt.branch ? <path data-aura="bolt-branch" d={bolt.branch} /> : null}
            </g>
          ))}
        </svg>
      ))}
    </>
  );
}

function Aurora({ seed }: LayerProps) {
  const ribbons = useMemo(() => {
    const random = auraRandom(`${seed}:ribbons`);
    return [0, 1, 2].map((index) => ({
      left: Math.round(14 + index * 24 + random() * 16),
      tilt: Math.round((random() - 0.5) * 30),
      duration: Math.round(10 + random() * 8),
      delay: -Math.round(random() * 12),
    }));
  }, [seed]);
  return (
    <>
      {ribbons.map((ribbon, index) => (
        <span
          key={index}
          data-aura={`ribbon ribbon-${index + 1}`}
          style={vars({
            "--left": `${ribbon.left}%`,
            "--tilt": `${ribbon.tilt}deg`,
            "--t": `${ribbon.duration}s`,
            "--d": `${ribbon.delay}s`,
          })}
        />
      ))}
      <span data-aura="rays" />
    </>
  );
}

function Stars({
  seed,
  group,
  density,
}: {
  readonly density: number;
  readonly seed: string;
  readonly group: "a" | "b";
}) {
  const stars = useMemo(
    () => auraSparks(seed, `stars-${group}`, Math.round(9 * density)),
    [seed, group, density],
  );
  return (
    <span data-aura={`stars stars-${group}`}>
      {stars.map((star, index) => (
        <span
          key={index}
          data-aura="star"
          style={vars({ "--x": `${star.x}%`, "--y": `${star.y}%`, "--s": `${star.size}px` })}
        />
      ))}
    </span>
  );
}

function NebulaBase({ density, seed }: LayerProps) {
  return (
    <>
      <Stars seed={seed} density={density} group="a" />
      <Stars seed={seed} density={density} group="b" />
    </>
  );
}

function Nebula({ seed }: LayerProps) {
  const extras = useMemo(() => {
    const [meteor, ...flares] = auraSparks(seed, "nebula", 3);
    return { meteor: meteor!, flares };
  }, [seed]);
  return (
    <>
      <span data-aura="cloud cloud-1" />
      <span data-aura="cloud cloud-2" />
      {extras.flares.map((flare, index) => (
        <span
          key={index}
          data-aura="flare"
          style={vars({
            "--x": `${Math.max(flare.x, 48)}%`,
            "--y": `${18 + flare.y * 0.6}%`,
            "--d": `${-flare.delay}s`,
          })}
        />
      ))}
      <span
        data-aura="meteor"
        style={vars({
          "--x": `${30 + extras.meteor.y * 0.3}%`,
          "--y": `${4 + extras.meteor.size * 6}%`,
          "--d": `${extras.meteor.delay}s`,
        })}
      />
    </>
  );
}

function EmbersBase() {
  return <span data-aura="heat" />;
}

function Embers({ density, seed }: LayerProps) {
  const embers = useMemo(
    () => auraSparks(seed, "embers", Math.round(14 * density)),
    [seed, density],
  );
  return (
    <>
      {embers.map((ember, index) => (
        <span
          key={index}
          data-aura={index % 3 === 0 ? "ember ember-alt" : "ember"}
          style={vars({
            "--x": `${ember.x}%`,
            "--s": `${ember.size * 1.3 + 1}px`,
            "--d": `${-ember.delay}s`,
            "--t": `${ember.duration}s`,
            "--drift": `${ember.drift}px`,
          })}
        />
      ))}
    </>
  );
}

function RainBase() {
  return (
    <>
      <span data-aura="mist" />
      <span data-aura="rain rain-far" />
      <span data-aura="rain rain-near" />
    </>
  );
}

function Rain({ seed }: LayerProps) {
  const storm = useMemo(() => auraSparks(seed, "storm", 1)[0]!, [seed]);
  return (
    <span
      data-aura="flash sheet"
      style={vars({ "--x": `${Math.max(storm.x, 60)}%`, "--d": `${storm.delay}s` })}
    />
  );
}

/** A gentle swell drawn as a contour line, repeated so the strip can slide seamlessly. */
const WAVE = (height: number, amplitude: number) => {
  const half = (x: number) =>
    `Q${x + 25} ${height - amplitude} ${x + 50} ${height} T${x + 100} ${height}`;
  return `M0 ${height} ${half(0)} ${half(100)} ${half(200)} ${half(300)}`;
};

function WavesBase({ seed }: LayerProps) {
  const shape = useMemo(() => {
    const random = auraRandom(`${seed}:waves`);
    return [
      { part: "wave wave-back", d: WAVE(28 + random() * 4, 6 + random() * 3) },
      { part: "wave wave-mid", d: WAVE(36 + random() * 3, 4 + random() * 3) },
      { part: "wave wave-front", d: WAVE(43 + random() * 3, 3 + random() * 2) },
    ];
  }, [seed]);
  return (
    <>
      {shape.map((wave) => (
        <svg key={wave.part} data-aura={wave.part} viewBox="0 0 400 54" preserveAspectRatio="none">
          <path d={wave.d} />
        </svg>
      ))}
    </>
  );
}

function Waves({ density, seed }: LayerProps) {
  const glints = useMemo(
    () => auraSparks(seed, "glints", Math.round(7 * density)),
    [seed, density],
  );
  return (
    <>
      {glints.map((glint, index) => (
        <span
          key={index}
          data-aura="glint"
          style={vars({
            "--x": `${glint.x}%`,
            "--y": `${58 + glint.y * 0.3}%`,
            "--d": `${-glint.delay}s`,
            "--t": `${glint.duration * 0.7}s`,
          })}
        />
      ))}
    </>
  );
}

function Glyphs({ density, seed }: LayerProps) {
  const columns = useMemo(() => auraGlyphColumns(seed, Math.round(6 * density)), [seed, density]);
  return (
    <>
      {columns.map((column, index) => (
        <span
          key={index}
          data-aura={index % 2 === 1 ? "glyphs glyphs-alt" : "glyphs"}
          style={vars({
            "--x": `${column.x}%`,
            "--d": `${-column.delay}s`,
            "--t": `${column.duration}s`,
          })}
        >
          {column.text}
        </span>
      ))}
    </>
  );
}

function Fireflies({ density, seed }: LayerProps) {
  const flies = useMemo(() => {
    const random = auraRandom(`${seed}:fireflies`);
    return auraSparks(seed, "fireflies", Math.round(10 * density)).map((fly) => ({
      ...fly,
      dx1: Math.round((random() - 0.5) * 34),
      dy1: Math.round((random() - 0.5) * 22),
      dx2: Math.round((random() - 0.5) * 34),
      dy2: Math.round((random() - 0.5) * 22),
    }));
  }, [seed, density]);
  return (
    <>
      {flies.map((fly, index) => (
        <span
          key={index}
          data-aura={index % 3 === 1 ? "firefly firefly-alt" : "firefly"}
          style={vars({
            "--x": `${fly.x}%`,
            "--y": `${12 + fly.y * 0.76}%`,
            "--s": `${fly.size + 1.4}px`,
            "--d": `${-fly.delay * 2}s`,
            "--t": `${fly.duration * 2.6}s`,
            "--blink": `${fly.duration * 0.55}s`,
            "--dx1": `${fly.dx1}px`,
            "--dy1": `${fly.dy1}px`,
            "--dx2": `${fly.dx2}px`,
            "--dy2": `${fly.dy2}px`,
          })}
        />
      ))}
    </>
  );
}

function Prism() {
  return (
    <>
      <span data-aura="prism-spin" />
      <span data-aura="prism-bands" />
    </>
  );
}

function GridBase() {
  return (
    <span data-aura="plane">
      <span data-aura="plane-lines" />
    </span>
  );
}

function Grid() {
  return <span data-aura="horizon" />;
}

const BASE_LAYERS: Partial<Record<SessionAuraEffect, (props: LayerProps) => ReactNode>> = {
  nebula: NebulaBase,
  embers: EmbersBase,
  rain: RainBase,
  waves: WavesBase,
  grid: GridBase,
};

const LAYERS: Record<SessionAuraEffect, (props: LayerProps) => ReactNode> = {
  lightning: Lightning,
  aurora: Aurora,
  nebula: Nebula,
  embers: Embers,
  rain: Rain,
  waves: Waves,
  glyphs: Glyphs,
  fireflies: Fireflies,
  prism: Prism,
  grid: Grid,
};

/**
 * A chat's animated background, drawn behind its list row. Pure decoration: hidden from
 * assistive tech, never part of anything an agent sees. `color` is any CSS color; `emblem`
 * is the chat's picture, shown large and faint where the light falls.
 */
export const SessionAura = memo(function SessionAura({
  effect,
  tuning,
  color,
  seed,
  tone = "quiet",
  presence = "live",
  emblem,
  className,
}: {
  readonly effect: SessionAuraEffect;
  readonly tuning?: string | undefined;
  readonly color: string;
  /** Usually the chat's id: keeps its colors, light, bolts and stars its own. */
  readonly seed: string;
  readonly tone?: SessionAuraTone;
  /**
   * "live" plays the effect; "rest" is a still, barely-there wash of the chat's color. List rows
   * rest until the chat works or is the open one, so motion in the list always means something.
   */
  readonly presence?: "rest" | "live";
  readonly emblem?: string | null | undefined;
  readonly className?: string;
}) {
  const tune = auraTuning(tuning);
  const rendered = isSessionAuraRendered(presence, tone);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  useAuraPause(rootRef, rendered, presence === "live");
  const look = useMemo(() => (rendered ? auraLook(seed) : null), [rendered, seed]);
  if (!rendered || look === null) return null;
  const BaseLayers = BASE_LAYERS[effect];
  const Layers = LAYERS[effect];
  return (
    <span
      ref={rootRef}
      aria-hidden
      data-session-aura=""
      data-detailed={tune.accent ? "" : undefined}
      data-presence={presence}
      data-effect={effect}
      data-tone={tone}
      data-flip={look.flip || undefined}
      className={className}
      style={vars({
        "--aura-src": color,
        "--aura-shade": look.shade,
        "--aura-tempo": look.tempo * tune.tempo,
        ...(tune.accent
          ? {
              "--aura-accent": tune.accent,
              "--aura-level": tune.strength,
              "--aura-spacing": 1 / tune.density,
            }
          : {}),
        "--lx": `${look.lightX}%`,
        "--ly": `${look.lightY}%`,
        "--sheen-d": `${look.sheenDelay}s`,
      })}
    >
      <span data-aura="tint" />
      {presence === "live" ? (
        <span data-aura="live">
          {BaseLayers ? <BaseLayers seed={seed} look={look} density={tune.density} /> : null}
          <span data-aura="blend">
            {emblem ? (
              <span data-aura="emblem" style={vars({ "--emblem": `url("${emblem}")` })} />
            ) : null}
            <span data-aura="light" />
            <Layers seed={seed} look={look} density={tune.density} />
            <span data-aura="sheen" />
          </span>
          <span data-aura="rim" />
        </span>
      ) : null}
    </span>
  );
});
