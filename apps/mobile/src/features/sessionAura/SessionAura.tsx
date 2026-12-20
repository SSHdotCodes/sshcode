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
import { Image, type ImageSource } from "expo-image";
import {
  createContext,
  Fragment,
  memo,
  type ReactNode,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type LayoutChangeEvent,
  Platform,
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from "react-native";
import Animated, {
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import Svg, {
  Circle,
  Defs,
  G,
  LinearGradient,
  Mask,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";

import { type AuraPalette, auraPalette, blendRgb } from "./auraColors";
import {
  type AuraTrack,
  EASE_IN,
  EASE_IN_OUT,
  EASE_OUT,
  EASE_STEP,
  sampleTracks,
} from "./auraKeyframes";
import { useAuraClock } from "./auraMotion";

import type { SessionAuraTone } from "./rowAuraLook";

export type { SessionAuraTone } from "./rowAuraLook";

/** CSS --aura-cycle while working: everything moves about 2.4x faster. */
const WORKING_CYCLE = 0.5;

/** CSS --aura-strength: how strongly a playing effect shows over the row (open or working). */
function auraStrength(tone: SessionAuraTone, dark: boolean) {
  if (tone === "working") return dark ? 0.58 : 0.5;
  if (!dark) return 0.32;
  return tone === "failed" ? 0.22 : 0.46;
}

/** CSS --crackle: how brightly lightning charges between strikes. */
function crackleStrength(tone: SessionAuraTone) {
  if (tone === "working") return 0.85;
  if (tone === "asking") return 0.7;
  if (tone === "failed") return 0.15;
  return 0.45;
}

interface AuraScope {
  readonly density: number;
  readonly seed: string;
  readonly look: AuraLook;
  readonly palette: AuraPalette;
  readonly dark: boolean;
  readonly tone: SessionAuraTone;
  readonly still: boolean;
  readonly clock: SharedValue<number>;
  readonly strength: SharedValue<number>;
  /** Where `strength` settles: still pictures use it directly. */
  readonly strengthTarget: number;
  /** The aura's size, for keyframes written in CSS percentages. */
  readonly size: SharedValue<{ w: number; h: number }>;
  /** The same size for drawings that need it (rays, rain, grid); 0 until laid out. */
  readonly width: number;
  readonly height: number;
}

const AuraScopeContext = createContext<AuraScope | null>(null);
const useAura = () => use(AuraScopeContext)!;

const absolute = { position: "absolute" } as const;
const fill = StyleSheet.absoluteFill;

/** A plain view painting CSS gradients (Animated.View drops them on Android). */
function Paint({
  image,
  style,
}: {
  readonly image: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  return (
    <View pointerEvents="none" style={[fill, style, { experimental_backgroundImage: image }]} />
  );
}

const hasTransform = (tracks: readonly AuraTrack[]) =>
  tracks.some(
    (track) => track.tx || track.ty || track.scale || track.scaleX || track.rotate || track.skewX,
  );

interface LayerBodyProps {
  readonly style: StyleProp<ViewStyle>;
  readonly opacity: number;
  readonly children?: ReactNode;
}

/** A piece that doesn't move: its mapper reads only the strength, so it never runs per frame. */
function SteadyLayer({ style, opacity, children }: LayerBodyProps) {
  const { strength } = useAura();
  const animated = useAnimatedStyle(() => ({ opacity: opacity * strength.value }));
  return (
    <Animated.View pointerEvents="none" style={[absolute, style, animated]}>
      {children}
    </Animated.View>
  );
}

function MovingLayer({
  tracks,
  style,
  opacity,
  children,
}: LayerBodyProps & { readonly tracks: readonly AuraTrack[] }) {
  const { clock, strength, size } = useAura();
  const moves = hasTransform(tracks);
  const animated = useAnimatedStyle(() => {
    const frame = sampleTracks(tracks, clock.value, size.value.w, size.value.h);
    return moves
      ? { opacity: opacity * frame.opacity * strength.value, transform: frame.transform }
      : { opacity: opacity * frame.opacity * strength.value };
  });
  return (
    <Animated.View pointerEvents="none" style={[absolute, style, animated]}>
      {children}
    </Animated.View>
  );
}

/**
 * One drawn piece of an aura: still under Reduce Motion (where flashes and sparks are left
 * out with `transient`), otherwise moved by its tracks on the UI thread.
 */
function Layer({
  tracks = NO_TRACKS,
  style,
  opacity = 1,
  transient = false,
  children,
}: {
  readonly tracks?: readonly AuraTrack[];
  readonly style?: StyleProp<ViewStyle>;
  readonly opacity?: number;
  readonly transient?: boolean;
  readonly children?: ReactNode;
}) {
  const { still, strengthTarget } = useAura();
  if (still) {
    if (transient) return null;
    return (
      <View pointerEvents="none" style={[absolute, style, { opacity: opacity * strengthTarget }]}>
        {children}
      </View>
    );
  }
  if (tracks.length === 0) {
    return (
      <SteadyLayer style={style} opacity={opacity}>
        {children}
      </SteadyLayer>
    );
  }
  return (
    <MovingLayer tracks={tracks} style={style} opacity={opacity}>
      {children}
    </MovingLayer>
  );
}

const NO_TRACKS: readonly AuraTrack[] = [];

// ---- Light shared by every effect ------------------------------------------------------

function Tint({ accent }: { accent: boolean }) {
  const { look, palette } = useAura();
  return (
    <Layer style={fill}>
      <Paint
        image={`${accent ? `radial-gradient(46% 87% at 65% 57%, ${palette.aura2(0.3)}, transparent 79%), ` : ""}radial-gradient(90% 150% at ${look.lightX}% ${look.lightY}%, ${palette.aura(0.16)}, transparent 70%), radial-gradient(84% 165% at 100% 100%, ${palette.wash(0.58)}, ${palette.wash(0.23)} 51%, transparent 96%)`}
      />
    </Layer>
  );
}

const BREATHE_LIGHT: readonly AuraTrack[] = [
  {
    period: 5.5,
    alternate: true,
    ease: EASE_IN_OUT,
    scale: [0, 0.82, 1, 1.12],
    opacity: [0, 0.55, 1, 1],
  },
];

function Light() {
  const { look, palette } = useAura();
  return (
    <Layer
      tracks={BREATHE_LIGHT}
      style={{
        left: `${look.lightX}%`,
        top: `${look.lightY}%`,
        marginLeft: -70,
        marginTop: -70,
        width: 140,
        height: 140,
      }}
    >
      <Paint
        image={`radial-gradient(closest-side, ${palette.core(0.26)}, ${palette.aura(0.14)} 42%, transparent)`}
      />
    </Layer>
  );
}

function Sheen() {
  const { look, palette, dark } = useAura();
  const tracks = useMemo<readonly AuraTrack[]>(
    () => [
      {
        period: 18,
        delay: look.sheenDelay,
        ease: EASE_IN_OUT,
        tx: [0, -1.3, 0.84, -1.3, 0.97, 4.2, 1, 4.2],
        txOfWidth: 0.26,
        skewX: [0, -18, 1, -18],
        opacity: [0, 0, 0.84, 0, 0.86, 1, 0.97, 1, 1, 0],
      },
    ],
    [look.sheenDelay],
  );
  const shine = dark ? palette.hot(0.2) : "rgba(255, 255, 255, 0.45)";
  return (
    <Layer tracks={tracks} transient style={{ top: "-30%", bottom: "-30%", left: 0, width: "26%" }}>
      <Paint image={`linear-gradient(100deg, transparent 15%, ${shine} 50%, transparent 85%)`} />
    </Layer>
  );
}

/** The rim pulses on the clock while working; its period is 1.9s of real time. */
const RIM_PULSE: readonly AuraTrack[] = [
  { period: 1.9 / WORKING_CYCLE, alternate: true, ease: EASE_IN_OUT, opacity: [0, 0.3, 1, 1] },
];

/** A chat that needs you flashes once (1.6s), then keeps a brighter edge. */
function useCallFlash(tone: SessionAuraTone, still: boolean) {
  const call = useSharedValue(tone === "asking" && !still ? 0 : 0.4);
  useEffect(() => {
    if (tone !== "asking" || still) {
      call.value = 0.4;
      return;
    }
    const step = (value: number, duration: number) => withTiming(value, { duration });
    call.value = 0;
    call.value = withSequence(step(0.85, 192), step(0.25, 192), step(0.8, 192), step(0.4, 1024));
  }, [call, tone, still]);
  return call;
}

function Rim({ radius }: { readonly radius: number }) {
  const { palette, tone, still, strength } = useAura();
  const call = useCallFlash(tone, still);
  const shadow = `inset 0 0 0 1px ${palette.aura(0.55)}, inset 0 0 10px ${palette.aura(0.14)}`;
  const callStyle = useAnimatedStyle(() => ({ opacity: call.value * strength.value }));
  const edge = { borderRadius: radius, boxShadow: shadow };
  if (tone === "asking") {
    return (
      <>
        <Animated.View pointerEvents="none" style={[fill, edge, callStyle]} />
        <Animated.View pointerEvents="none" style={[fill, callStyle]}>
          <AskingGlow />
        </Animated.View>
      </>
    );
  }
  // Idle rows stay unframed; the edge lights up only while the agent works or needs you.
  if (tone !== "working" || still) return null;
  return <Layer tracks={RIM_PULSE} style={[fill, edge]} />;
}

function AskingGlow() {
  const { look, palette } = useAura();
  return (
    <Paint
      image={`radial-gradient(110% 150% at ${look.lightX}% 50%, ${palette.aura(0.4)}, transparent 72%)`}
    />
  );
}

const FLOAT: readonly AuraTrack[] = [
  {
    period: 9,
    alternate: true,
    ease: EASE_IN_OUT,
    tx: [0, 0, 1, -6],
    ty: [0, 4, 1, -4],
    rotate: [0, -9, 1, -3],
    scale: [0, 0.96, 1, 1.04],
  },
];

function Emblem({ source }: { readonly source: ImageSource }) {
  const { dark } = useAura();
  return (
    <Layer
      tracks={FLOAT}
      opacity={dark ? 0.12 : 0.14}
      style={{ right: "5%", top: "50%", marginTop: -37, width: 74, height: 74 }}
    >
      <Image
        source={source}
        style={fill}
        contentFit="contain"
        accessible={false}
        recyclingKey={source.uri}
      />
    </Layer>
  );
}

// ---- Lightning -----------------------------------------------------------------------

/** The bounding box of a path's points, in its 100 x 54 box, padded for strokes. */
function pathBox(paths: ReadonlyArray<string | null>, padX: number, padY: number) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const path of paths) {
    if (!path) continue;
    const numbers = path.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    for (let at = 0; at + 1 < numbers.length; at += 2) {
      x0 = Math.min(x0, numbers[at]!);
      x1 = Math.max(x1, numbers[at]!);
      y0 = Math.min(y0, numbers[at + 1]!);
      y1 = Math.max(y1, numbers[at + 1]!);
    }
  }
  x0 -= padX;
  x1 += padX;
  y0 -= padY;
  y1 += padY;
  return {
    viewBox: `${x0} ${y0} ${x1 - x0} ${y1 - y0}`,
    style: {
      left: `${x0}%`,
      top: `${(y0 / 54) * 100}%`,
      width: `${x1 - x0}%`,
      height: `${((y1 - y0) / 54) * 100}%`,
    } satisfies ViewStyle,
  };
}

const STRIKE_PERIOD = 7;
const FLASH_STOPS = [0, 0, 0.925, 0, 0.93, 0.3, 0.938, 0.08, 0.944, 0.42, 0.99, 0, 1, 0];
const STRIKE_STOPS = [0, 0, 0.925, 0, 0.93, 1, 0.937, 0.1, 0.943, 1, 0.958, 0.6, 0.984, 0.14, 1, 0];

function Flash({
  x,
  delay,
  period,
}: {
  readonly x: number;
  readonly delay: number;
  readonly period: number;
}) {
  const { palette } = useAura();
  const tracks = useMemo<readonly AuraTrack[]>(
    () => [{ period, delay, opacity: FLASH_STOPS }],
    [period, delay],
  );
  return (
    <Layer
      tracks={tracks}
      transient
      style={{ top: "-45%", bottom: "-45%", left: `${x - 34}%`, width: "68%" }}
    >
      <Paint
        image={`radial-gradient(closest-side, ${palette.core(0.55)}, ${palette.aura(0.28)} 55%, transparent)`}
      />
    </Layer>
  );
}

const BOLT_LAYERS = [
  { key: "haze", width: 8, branch: 6, color: "aura", opacity: 0.06 },
  { key: "glow", width: 3.5, branch: 3, color: "aura", opacity: 0.28 },
  { key: "core", width: 1.8, branch: 1.1, color: "core", opacity: 1 },
  { key: "hot", width: 0.7, branch: 0.7, color: "hot", opacity: 1 },
] as const;

function Lightning() {
  const { density, seed, look, palette, tone } = useAura();
  const bolts = useMemo(() => auraBolts(seed), [seed]);
  const crackles = useMemo(
    () => auraCrackles(seed, look, Math.round(8 * density)),
    [seed, look, density],
  );
  const charge = crackleStrength(tone);
  const crackleTracks = useMemo(
    () =>
      crackles.map((crackle): readonly AuraTrack[] => [
        {
          period: 2.4,
          delay: -crackle.delay,
          ease: EASE_STEP,
          opacity: [
            0,
            0,
            0.06,
            charge,
            0.1,
            0,
            0.14,
            charge * 0.7,
            0.19,
            charge * 0.25,
            0.24,
            charge,
            0.28,
            0,
            1,
            0,
          ],
        },
      ]),
    [crackles, charge],
  );
  const boltTracks = useMemo(
    () =>
      bolts.map((bolt): readonly AuraTrack[] => [
        { period: STRIKE_PERIOD, delay: bolt.delay, opacity: STRIKE_STOPS },
      ]),
    [bolts],
  );
  return (
    <>
      {crackles.map((crackle, index) => {
        const box = pathBox([crackle.path], 2, 2);
        return (
          <Layer key={`crackle-${index}`} tracks={crackleTracks[index]} transient style={box.style}>
            <Svg width="100%" height="100%" viewBox={box.viewBox} preserveAspectRatio="none">
              <Path
                d={crackle.path}
                fill="none"
                stroke={palette.aura(0.4)}
                strokeWidth={3.4}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
              <Path
                d={crackle.path}
                fill="none"
                stroke={palette.core()}
                strokeWidth={1.3}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </Svg>
          </Layer>
        );
      })}
      {bolts.map((bolt, index) => (
        <Flash key={`flash-${index}`} x={bolt.x} delay={bolt.delay} period={STRIKE_PERIOD} />
      ))}
      {bolts.map((bolt, index) => {
        const box = pathBox([bolt.path, bolt.branch], 4, 3);
        return (
          <Layer key={`bolt-${index}`} tracks={boltTracks[index]} transient style={box.style}>
            <Svg width="100%" height="100%" viewBox={box.viewBox} preserveAspectRatio="none">
              {BOLT_LAYERS.map((layer) => (
                <G
                  key={layer.key}
                  fill="none"
                  stroke={palette[layer.color]()}
                  strokeOpacity={layer.opacity}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <Path d={bolt.path} strokeWidth={layer.width} vectorEffect="non-scaling-stroke" />
                  {bolt.branch ? (
                    <Path
                      d={bolt.branch}
                      strokeWidth={layer.branch}
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}
                </G>
              ))}
            </Svg>
          </Layer>
        );
      })}
    </>
  );
}

// ---- Aurora ---------------------------------------------------------------------------

function Aurora() {
  const { seed, look, palette, width, height } = useAura();
  const ribbons = useMemo(() => {
    const random = auraRandom(`${seed}:ribbons`);
    return [0, 1, 2].map((index) => {
      const left = Math.round(14 + index * 24 + random() * 16);
      const tilt = Math.round((random() - 0.5) * 30);
      const period = Math.round(10 + random() * 8);
      const delay = -Math.round(random() * 12);
      const tracks: readonly AuraTrack[] = [
        {
          period,
          delay,
          alternate: true,
          ease: EASE_IN_OUT,
          tx: [0, -0.18, 1, 0.2],
          txOfWidth: 0.7,
          ty: [0, 0.07, 1, -0.08],
          tyOfHeight: 2,
          rotate: [0, tilt - 11, 1, tilt + 11],
          scaleX: [0, 0.86, 1, 1.18],
        },
      ];
      return { left, tracks };
    });
  }, [seed]);
  const colors = [palette.aura, palette.aura2, palette.aura3];
  return (
    <>
      {ribbons.map((ribbon, index) => (
        <Layer
          key={index}
          tracks={ribbon.tracks}
          opacity={index === 2 ? 0.75 : 1}
          style={{ top: "-50%", left: `${ribbon.left}%`, width: "70%", height: "200%" }}
        >
          <Paint image={`radial-gradient(closest-side, ${colors[index]!(0.4)}, transparent)`} />
        </Layer>
      ))}
      {width > 0 ? <Rays look={look} palette={palette} width={width} height={height} /> : null}
    </>
  );
}

const RAYS: readonly AuraTrack[] = [
  {
    period: 8,
    alternate: true,
    ease: EASE_IN_OUT,
    tx: [0, -0.05, 1, 0.05],
    txOfWidth: 1.2,
    skewX: [0, -10, 1, 10],
    opacity: [0, 0.3, 1, 0.6],
  },
];

/** Thin vertical rays every 21px, brightest around the light, fading out from it. */
function Rays({
  look,
  palette,
  width,
  height,
}: {
  readonly look: AuraLook;
  readonly palette: AuraPalette;
  readonly width: number;
  readonly height: number;
}) {
  const { density } = useAura();
  const boxWidth = width * 1.2;
  const boxHeight = height * 1.4;
  const { first, second } = useMemo(() => {
    let firstPath = "";
    let secondPath = "";
    for (let x = 0; x < boxWidth; x += 21 / density) {
      firstPath += `M${x + 5.4} 0h1.6v${boxHeight}h-1.6z`;
      secondPath += `M${x + 13.5} 0h1v${boxHeight}h-1z`;
    }
    return { first: firstPath, second: secondPath };
  }, [boxWidth, boxHeight, density]);
  // The rays box starts 10% left of the row: its light sits at the row's light.
  const cx = ((look.lightX + 10) / 120) * boxWidth;
  return (
    <Layer tracks={RAYS} style={{ top: "-20%", bottom: "-20%", left: "-10%", right: "-10%" }}>
      <Svg width="100%" height="100%">
        <Defs>
          <RadialGradient
            id="rays-mask"
            cx={cx}
            cy={boxHeight * 0.38}
            rx={boxWidth * 0.42}
            ry={boxHeight * 0.75}
            gradientUnits="userSpaceOnUse"
          >
            <Stop offset="0" stopColor="#fff" stopOpacity={1} />
            <Stop offset="1" stopColor="#fff" stopOpacity={0} />
          </RadialGradient>
          <Mask id="rays">
            <Rect width={boxWidth} height={boxHeight} fill="url(#rays-mask)" />
          </Mask>
        </Defs>
        <G mask="url(#rays)">
          <Path d={first} fill={palette.aura2(0.34)} />
          <Path d={second} fill={palette.core(0.26)} />
        </G>
      </Svg>
    </Layer>
  );
}

// ---- Nebula ---------------------------------------------------------------------------

const DRIFT = (period: number, delay: number): readonly AuraTrack[] => [
  {
    period,
    delay,
    alternate: true,
    ease: EASE_IN_OUT,
    tx: [0, -0.11, 1, 0.13],
    txOfWidth: 0.62,
    ty: [0, -0.07, 1, 0.08],
    tyOfHeight: 2.28,
    scale: [0, 0.9, 1, 1.14],
  },
];
const CLOUD_1 = DRIFT(16, 0);
const CLOUD_2 = DRIFT(21, -8);
const TWINKLE_A: readonly AuraTrack[] = [
  { period: 4.2, alternate: true, ease: EASE_IN_OUT, opacity: [0, 0.12, 1, 1] },
];
const TWINKLE_B: readonly AuraTrack[] = [
  { period: 5.4, delay: -2.6, alternate: true, ease: EASE_IN_OUT, opacity: [0, 0.12, 1, 1] },
];

function Stars({ group }: { readonly group: "a" | "b" }) {
  const { density, seed, palette, still } = useAura();
  const stars = useMemo(
    () => auraSparks(seed, `stars-${group}`, Math.round(9 * density)),
    [seed, group, density],
  );
  return (
    <Layer tracks={group === "a" ? TWINKLE_A : TWINKLE_B} opacity={still ? 0.6 : 1} style={fill}>
      <Svg width="100%" height="100%">
        {stars.map((star, index) => (
          <Fragment key={index}>
            <Circle
              cx={`${star.x}%`}
              cy={`${star.y}%`}
              r={star.size * 1.6}
              fill={palette.aura(0.3)}
            />
            <Circle cx={`${star.x}%`} cy={`${star.y}%`} r={star.size / 2} fill={palette.hot()} />
          </Fragment>
        ))}
      </Svg>
    </Layer>
  );
}

function Flare({
  x,
  y,
  delay,
}: {
  readonly x: number;
  readonly y: number;
  readonly delay: number;
}) {
  const { palette } = useAura();
  const tracks = useMemo<readonly AuraTrack[]>(
    () => [
      {
        period: 3.6,
        delay,
        alternate: true,
        ease: EASE_IN_OUT,
        scale: [0, 0.45, 1, 1.15],
        rotate: [0, 0, 1, 20],
        opacity: [0, 0.35, 1, 1],
      },
    ],
    [delay],
  );
  return (
    <Layer
      tracks={tracks}
      style={{
        left: `${x}%`,
        top: `${y}%`,
        width: 13,
        height: 13,
        marginLeft: -6.5,
        marginTop: -6.5,
      }}
    >
      <Svg width={13} height={13}>
        <Defs>
          <RadialGradient id="flare" cx="50%" cy="50%" r="50%">
            <Stop offset="0" stopColor={palette.hot()} />
            <Stop offset="0.18" stopColor={palette.hot()} />
            <Stop offset="0.31" stopColor={palette.aura(0.6)} />
            <Stop offset="0.62" stopColor={palette.aura(0)} />
          </RadialGradient>
          <LinearGradient id="flare-h" x1="0" y1="0" x2="1" y2="0">
            <Stop offset="0" stopColor={palette.core(0)} />
            <Stop offset="0.5" stopColor={palette.core()} />
            <Stop offset="1" stopColor={palette.core(0)} />
          </LinearGradient>
          <LinearGradient id="flare-v" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={palette.core(0)} />
            <Stop offset="0.5" stopColor={palette.core()} />
            <Stop offset="1" stopColor={palette.core(0)} />
          </LinearGradient>
        </Defs>
        <Rect width={13} height={13} fill="url(#flare)" />
        <Rect y={6} width={13} height={1} fill="url(#flare-h)" />
        <Rect x={6} width={1} height={13} fill="url(#flare-v)" />
      </Svg>
    </Layer>
  );
}

function Nebula() {
  const { seed, look, palette } = useAura();
  const extras = useMemo(() => {
    const [meteor, ...flares] = auraSparks(seed, "nebula", 3);
    return { meteor: meteor!, flares };
  }, [seed]);
  const meteorTracks = useMemo<readonly AuraTrack[]>(
    () => [
      {
        period: 11,
        delay: extras.meteor.delay,
        ease: EASE_IN,
        rotateFirst: true,
        rotate: [0, 16, 1, 16],
        tx: [0, 0, 0.88, 0, 0.96, 150, 1, 150],
        opacity: [0, 0, 0.88, 0, 0.895, 1, 0.96, 0, 1, 0],
      },
    ],
    [extras.meteor.delay],
  );
  const cloud = (color: string) => `radial-gradient(closest-side, ${color}, transparent 78%)`;
  return (
    <>
      <Layer
        tracks={CLOUD_1}
        style={{ top: "-64%", left: `${look.lightX - 40}%`, width: "62%", height: "228%" }}
      >
        <Paint image={cloud(palette.aura(0.55))} />
      </Layer>
      <Layer tracks={CLOUD_2} style={{ top: "-64%", left: "58%", width: "62%", height: "228%" }}>
        <Paint image={cloud(palette.aura2(0.55))} />
      </Layer>
      <Stars group="a" />
      <Stars group="b" />
      {extras.flares.map((flare, index) => (
        <Flare key={index} x={Math.max(flare.x, 48)} y={18 + flare.y * 0.6} delay={-flare.delay} />
      ))}
      <Layer
        tracks={meteorTracks}
        transient
        style={{
          left: `${30 + extras.meteor.y * 0.3}%`,
          top: `${4 + extras.meteor.size * 6}%`,
          width: 44,
          height: 1.5,
          borderRadius: 1,
          overflow: "hidden",
        }}
      >
        <Paint
          image={`linear-gradient(90deg, transparent, ${palette.core()} 80%, ${palette.hot()})`}
        />
      </Layer>
    </>
  );
}

// ---- Embers ---------------------------------------------------------------------------

const BREATHE: readonly AuraTrack[] = [
  { period: 3.6, alternate: true, ease: EASE_IN_OUT, opacity: [0, 0.5, 1, 1] },
];

/** A spark: a hot core in its color with a soft glow around it (the web's box-shadow). */
const sparkImage = (hot: string, color: (alpha: number) => string) =>
  `radial-gradient(closest-side, ${hot}, ${hot} 7%, ${color(0.8)} 12%, ${color(0.42)} 24%, ${color(0.12)} 52%, transparent)`;

function Embers() {
  const { density, seed, look, palette } = useAura();
  const embers = useMemo(
    () =>
      auraSparks(seed, "embers", Math.round(14 * density)).map((ember, index) => {
        const size = ember.size * 1.3 + 1;
        const drift = look.flip ? -ember.drift : ember.drift;
        const tracks: readonly AuraTrack[] = [
          {
            period: ember.duration,
            delay: -ember.delay,
            ease: EASE_OUT,
            tx: [0, 0, 0.55, drift * 0.4, 1, drift],
            ty: [0, 0, 0.55, -36, 1, -64],
            scale: [0, 1, 0.55, 0.85, 1, 0.3],
            opacity: [0, 0, 0.12, 1, 0.75, 0.85, 1, 0],
          },
        ];
        return { x: ember.x, size, alt: index % 3 === 0, tracks };
      }),
    [seed, look.flip, density],
  );
  return (
    <>
      <Layer tracks={BREATHE} style={{ left: 0, right: 0, bottom: 0, height: "75%" }}>
        <Paint
          image={`radial-gradient(60% 100% at ${look.lightX}% 100%, ${palette.aura2(0.22)}, transparent), linear-gradient(to top, ${palette.aura(0.18)}, transparent)`}
        />
      </Layer>
      {embers.map((ember, index) => {
        const glow = ember.size * 4;
        return (
          <Layer
            key={index}
            tracks={ember.tracks}
            transient
            style={{
              left: `${ember.x}%`,
              bottom: -4 - (glow - ember.size) / 2,
              marginLeft: -(glow - ember.size) / 2,
              width: glow,
              height: glow,
            }}
          >
            <Paint image={sparkImage(palette.hot(), ember.alt ? palette.aura2 : palette.aura)} />
          </Layer>
        );
      })}
    </>
  );
}

// ---- Rain -----------------------------------------------------------------------------

/** Four drops in a 46 x 40 tile, as the web's rain mask draws them. */
const DROPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [9, 2, -2, 9],
  [31, 13, -2, 9],
  [20, 26, -2, 9],
  [42, 31, -1.6, 7],
];

function RainSheet({
  tileWidth,
  tileHeight,
  period,
  rx,
  ry,
  opacity,
}: {
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly period: number;
  readonly rx: number;
  readonly ry: number;
  readonly opacity: number;
}) {
  const { density, palette, look, width, height } = useAura();
  const boxWidth = width * 0.86 + 24;
  const boxHeight = height + 80;
  const path = useMemo(() => {
    const sx = tileWidth / 46 / density;
    const sy = tileHeight / 40;
    let d = "";
    for (let ty = 0; ty < boxHeight; ty += tileHeight) {
      for (let tx = 0; tx < boxWidth; tx += tileWidth / density) {
        for (const [x, y, dx, dy] of DROPS) {
          d += `M${(tx + x * sx).toFixed(1)} ${(ty + y * sy).toFixed(1)}l${(dx * sx).toFixed(2)} ${(dy * sy).toFixed(2)}`;
        }
      }
    }
    return d;
  }, [boxWidth, boxHeight, tileWidth, tileHeight, density]);
  const tracks = useMemo<readonly AuraTrack[]>(
    () => [{ period, tx: [0, 0, 1, look.flip ? -rx : rx], ty: [0, 0, 1, ry] }],
    [period, rx, ry, look.flip],
  );
  return (
    <Layer
      tracks={tracks}
      transient
      opacity={opacity}
      style={{ top: -40, bottom: -40, left: "14%", right: -24 }}
    >
      <View style={[fill, look.flip ? { transform: [{ scaleX: -1 }] } : null]}>
        <Svg width="100%" height="100%">
          <Path
            d={path}
            stroke={palette.core()}
            strokeWidth={1.1 * (tileWidth / 46)}
            strokeLinecap="round"
            fill="none"
          />
        </Svg>
      </View>
    </Layer>
  );
}

function Rain() {
  const { seed, look, palette, width } = useAura();
  const storm = useMemo(() => auraSparks(seed, "storm", 1)[0]!, [seed]);
  return (
    <>
      <Layer style={fill}>
        <Paint
          image={`radial-gradient(70% 120% at ${look.lightX}% 100%, ${palette.aura2(0.26)}, transparent), linear-gradient(180deg, ${palette.aura(0.18)}, transparent 45%, ${palette.aura(0.26)})`}
        />
      </Layer>
      <Flash x={Math.max(storm.x, 60)} delay={storm.delay} period={13} />
      {width > 0 ? (
        <>
          <RainSheet tileWidth={32} tileHeight={28} period={1.7} rx={-6.2} ry={28} opacity={0.45} />
          <RainSheet tileWidth={46} tileHeight={40} period={1.05} rx={-8.9} ry={40} opacity={0.9} />
        </>
      ) : null}
    </>
  );
}

// ---- Waves ----------------------------------------------------------------------------

/** A gentle swell drawn as a contour line, repeated so the strip can slide seamlessly. */
const WAVE = (height: number, amplitude: number) => {
  const half = (x: number) =>
    `Q${x + 25} ${height - amplitude} ${x + 50} ${height} T${x + 100} ${height}`;
  return `M0 ${height} ${half(0)} ${half(100)} ${half(200)} ${half(300)}`;
};

const slide = (period: number, reverse: boolean): readonly AuraTrack[] => [
  { period, tx: reverse ? [0, -0.25, 1, 0] : [0, 0, 1, -0.25], txOfWidth: 2 },
];

function Waves() {
  const { density, seed, look, palette } = useAura();
  const waves = useMemo(() => {
    const random = auraRandom(`${seed}:waves`);
    return [
      {
        d: WAVE(28 + random() * 4, 6 + random() * 3),
        color: palette.aura2(0.5),
        tracks: slide(13, look.flip),
      },
      {
        d: WAVE(36 + random() * 3, 4 + random() * 3),
        color: palette.aura3(0.65),
        tracks: slide(9, !look.flip),
      },
      {
        d: WAVE(43 + random() * 3, 3 + random() * 2),
        color: palette.core(0.8),
        tracks: slide(6.5, look.flip),
      },
    ];
  }, [seed, look.flip, palette]);
  const glints = useMemo(
    () =>
      auraSparks(seed, "glints", Math.round(7 * density)).map((glint) => ({
        x: glint.x,
        y: 58 + glint.y * 0.3,
        tracks: [
          {
            period: glint.duration * 0.7,
            delay: -glint.delay,
            ease: EASE_IN_OUT,
            scaleX: [0, 0.4, 0.45, 1.4, 1, 0.4],
            opacity: [0, 0, 0.45, 1, 0.6, 0.2, 1, 0],
          },
        ] satisfies readonly AuraTrack[],
      })),
    [seed, density],
  );
  return (
    <>
      {waves.map((wave, index) => (
        <Layer
          key={index}
          tracks={wave.tracks}
          style={{ left: 0, bottom: 0, width: "200%", height: "100%" }}
        >
          <Svg width="100%" height="100%" viewBox="0 0 400 54" preserveAspectRatio="none">
            <Path
              d={wave.d}
              fill="none"
              stroke={wave.color}
              strokeWidth={1.1}
              vectorEffect="non-scaling-stroke"
            />
          </Svg>
        </Layer>
      ))}
      {glints.map((glint, index) => (
        <Layer
          key={`glint-${index}`}
          tracks={glint.tracks}
          transient
          style={{ left: `${glint.x}%`, top: `${glint.y}%`, width: 10, height: 2 }}
        >
          <Paint image={`radial-gradient(closest-side, ${palette.hot()}, transparent)`} />
        </Layer>
      ))}
    </>
  );
}

// ---- Glyphs ---------------------------------------------------------------------------

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
const GLYPH_LINE = 9;

function Glyphs() {
  const { density, seed, palette, height } = useAura();
  const fall = height + 8;
  const columns = useMemo(
    () =>
      auraGlyphColumns(seed, Math.round(6 * density)).map((column) => {
        const glyphs = Array.from(column.text);
        const tracks: readonly AuraTrack[] = [
          {
            period: column.duration,
            delay: -column.delay,
            ty: [0, -glyphs.length * GLYPH_LINE, 1, fall],
            opacity: [0, 0, 0.1, 0.6, 0.8, 0.5, 1, 0],
          },
        ];
        return { x: column.x, glyphs, tracks };
      }),
    [seed, fall, density],
  );
  return (
    <>
      {columns.map((column, index) => {
        const alt = index % 2 === 1;
        const color = alt ? palette.glyphAlt : palette.core;
        const glyphs = column.glyphs;
        return (
          <Layer
            key={index}
            tracks={column.tracks}
            transient
            style={{ left: `${column.x}%`, top: 0, width: 12, marginLeft: -2 }}
          >
            <Text
              allowFontScaling={false}
              style={{
                fontFamily: MONO,
                fontSize: 8,
                fontWeight: "600",
                lineHeight: GLYPH_LINE,
                textAlign: "center",
                textShadowColor: alt ? palette.aura2() : palette.aura(),
                textShadowRadius: 4,
              }}
            >
              {/* The web fades each column in from the top with a mask; here each glyph does. */}
              {glyphs.map((glyph, at) => (
                <Text
                  key={at}
                  style={{ color: color(Math.min(1, (at + 0.5) / (glyphs.length * 0.7))) }}
                >
                  {at ? `\n${glyph}` : glyph}
                </Text>
              ))}
            </Text>
          </Layer>
        );
      })}
    </>
  );
}

// ---- Fireflies ------------------------------------------------------------------------

function Fireflies() {
  const { density, seed, palette } = useAura();
  const flies = useMemo(() => {
    const random = auraRandom(`${seed}:fireflies`);
    return auraSparks(seed, "fireflies", Math.round(10 * density)).map((fly, index) => {
      const dx1 = Math.round((random() - 0.5) * 34);
      const dy1 = Math.round((random() - 0.5) * 22);
      const dx2 = Math.round((random() - 0.5) * 34);
      const dy2 = Math.round((random() - 0.5) * 22);
      const tracks: readonly AuraTrack[] = [
        {
          period: fly.duration * 2.6,
          delay: -fly.delay * 2,
          ease: EASE_IN_OUT,
          tx: [0, 0, 0.33, dx1, 0.66, dx2, 1, 0],
          ty: [0, 0, 0.33, dy1, 0.66, dy2, 1, 0],
        },
        {
          period: fly.duration * 0.55,
          delay: -fly.delay * 2,
          alternate: true,
          ease: EASE_IN_OUT,
          opacity: [0, 0.08, 0.3, 0.08, 1, 1],
        },
      ];
      return { x: fly.x, y: 12 + fly.y * 0.76, size: fly.size + 1.4, alt: index % 3 === 1, tracks };
    });
  }, [seed, density]);
  return (
    <>
      {flies.map((fly, index) => {
        const glow = fly.size * 5;
        return (
          <Layer
            key={index}
            tracks={fly.tracks}
            transient
            style={{
              left: `${fly.x}%`,
              top: `${fly.y}%`,
              width: glow,
              height: glow,
              marginLeft: -glow / 2,
              marginTop: -glow / 2,
            }}
          >
            <Paint image={sparkImage(palette.hot(), fly.alt ? palette.aura2 : palette.aura)} />
          </Layer>
        );
      })}
    </>
  );
}

// ---- Prism ----------------------------------------------------------------------------

const PRISM_SIZE = 130;
const PRISM_WEDGES = 48;

/** The web's conic gradient, drawn as thin wedges at half size and scaled up (it is soft). */
function PrismWheel({ palette }: { readonly palette: AuraPalette }) {
  const wedges = useMemo(() => {
    const center = PRISM_SIZE / 2;
    const reach = PRISM_SIZE;
    const stops = palette.prism;
    return Array.from({ length: PRISM_WEDGES }, (_, index) => {
      const from = (index / PRISM_WEDGES) * Math.PI * 2 - Math.PI / 2;
      const to = ((index + 1.08) / PRISM_WEDGES) * Math.PI * 2 - Math.PI / 2;
      const along = ((index + 0.5) / PRISM_WEDGES) * (stops.length - 1);
      const stop = Math.min(stops.length - 2, Math.floor(along));
      return {
        d: `M${center} ${center}L${center + Math.cos(from) * reach} ${center + Math.sin(from) * reach}L${center + Math.cos(to) * reach} ${center + Math.sin(to) * reach}Z`,
        color: blendRgb(stops[stop]!, stops[stop + 1]!, along - stop),
      };
    });
  }, [palette]);
  return (
    <Svg width={PRISM_SIZE} height={PRISM_SIZE}>
      <Defs>
        <RadialGradient id="prism-mask" cx="50%" cy="50%" r="50%">
          <Stop offset="0" stopColor="#fff" />
          <Stop offset="0.2" stopColor="#fff" />
          <Stop offset="0.55" stopColor="#fff" stopOpacity={0.5} />
          <Stop offset="1" stopColor="#fff" stopOpacity={0} />
        </RadialGradient>
        <Mask id="prism">
          <Rect width={PRISM_SIZE} height={PRISM_SIZE} fill="url(#prism-mask)" />
        </Mask>
      </Defs>
      <G mask="url(#prism)">
        {wedges.map((wedge, index) => (
          <Path key={index} d={wedge.d} fill={wedge.color} />
        ))}
      </G>
    </Svg>
  );
}

const BANDS: readonly AuraTrack[] = [
  {
    period: 7,
    alternate: true,
    ease: EASE_IN_OUT,
    tx: [0, -24, 1, 24],
    opacity: [0, 0.35, 1, 1],
  },
];

/** Diagonal bands of light (115deg, every 46px), fading out from the light. */
function PrismBands({ width, height }: { readonly width: number; readonly height: number }) {
  const { density, look, palette } = useAura();
  const boxWidth = width * 1.8;
  const boxHeight = height * 1.6;
  const diagonal = Math.hypot(boxWidth, boxHeight);
  const paths = useMemo(() => {
    let hot = "";
    let second = "";
    for (let x = -diagonal; x < diagonal; x += 46 / density) {
      hot += `M${x + 19.5} ${-diagonal}h3v${diagonal * 2}h-3z`;
      second += `M${x + 22.5} ${-diagonal}h3v${diagonal * 2}h-3z`;
    }
    return { hot, second };
  }, [diagonal, density]);
  // The box starts 40% of the row left of it: its light sits at the row's light.
  const cx = ((look.lightX + 40) / 180) * boxWidth;
  return (
    <Layer tracks={BANDS} style={{ top: "-30%", bottom: "-30%", left: "-40%", right: "-40%" }}>
      <Svg width="100%" height="100%">
        <Defs>
          <RadialGradient
            id="bands-mask"
            cx={cx}
            cy={boxHeight / 2}
            rx={boxWidth * 0.5}
            ry={boxHeight * 0.8}
            gradientUnits="userSpaceOnUse"
          >
            <Stop offset="0" stopColor="#fff" stopOpacity={1} />
            <Stop offset="1" stopColor="#fff" stopOpacity={0} />
          </RadialGradient>
          <Mask id="bands">
            <Rect width={boxWidth} height={boxHeight} fill="url(#bands-mask)" />
          </Mask>
        </Defs>
        <G mask="url(#bands)">
          <G
            transform={`rotate(25 ${boxWidth / 2} ${boxHeight / 2}) translate(${boxWidth / 2} ${boxHeight / 2})`}
          >
            <Path d={paths.hot} fill={palette.hot(0.34)} />
            <Path d={paths.second} fill={palette.aura2(0.3)} />
          </G>
        </G>
      </Svg>
    </Layer>
  );
}

function Prism() {
  const { look, palette, width, height } = useAura();
  const spin = useMemo<readonly AuraTrack[]>(
    () => [{ period: 16, rotate: [0, 0, 1, look.flip ? -360 : 360], scale: [0, 2, 1, 2] }],
    [look.flip],
  );
  return (
    <>
      <Layer
        tracks={spin}
        opacity={0.22}
        style={{
          left: `${look.lightX}%`,
          top: `${look.lightY}%`,
          marginLeft: -PRISM_SIZE / 2,
          marginTop: -PRISM_SIZE / 2,
          width: PRISM_SIZE,
          height: PRISM_SIZE,
          // Still frames keep the full size the spin draws at.
          transform: [{ scale: 2 }],
        }}
      >
        <PrismWheel palette={palette} />
      </Layer>
      {width > 0 ? <PrismBands width={width} height={height} /> : null}
    </>
  );
}

// ---- Synth grid -----------------------------------------------------------------------

/** The plane's own height: deep enough to pass the row's bottom, short of the eye. */
const PLANE_HEIGHT = 72;
/** The web's plane fades in over its first 36px (40% of 90px). */
const planeFade = (y: number) => Math.min(1, Math.max(0, y / 36));

function Grid() {
  const { density, look, palette, width } = useAura();
  const planeWidth = width * 2.2;
  const verticals = useMemo(() => {
    let d = "";
    for (let x = 0; x < planeWidth; x += 20 / density) d += `M${x + 0.5} 0V${PLANE_HEIGHT}`;
    return d;
  }, [planeWidth, density]);
  const lines = useMemo(
    () =>
      [-1, 17, 35].map((y) => ({
        y,
        tracks: [
          { period: 1.6, ty: [0, y, 1, y + 18], opacity: [0, planeFade(y), 1, planeFade(y + 18)] },
        ] satisfies readonly AuraTrack[],
      })),
    [],
  );
  return (
    <>
      <Layer opacity={0.6} style={{ left: 0, right: 0, top: "44%", height: 1 }}>
        <Paint
          image={`linear-gradient(90deg, transparent, ${palette.core()} 50%, ${palette.hot()} ${look.lightX}%, ${palette.core()})`}
        />
      </Layer>
      {width > 0 ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: "44%",
            left: "-60%",
            width: "220%",
            height: PLANE_HEIGHT,
            overflow: "hidden",
            transformOrigin: "top",
            transform: [{ perspective: 70 }, { rotateX: "58deg" }],
          }}
        >
          <Layer style={fill}>
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient
                  id="plane-fade"
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="36"
                  gradientUnits="userSpaceOnUse"
                >
                  <Stop offset="0" stopColor={palette.aura()} stopOpacity={0} />
                  <Stop offset="1" stopColor={palette.aura()} stopOpacity={0.42} />
                </LinearGradient>
              </Defs>
              <Path d={verticals} stroke="url(#plane-fade)" strokeWidth={1} />
            </Svg>
          </Layer>
          {lines.map((line) => (
            <Layer
              key={line.y}
              tracks={line.tracks}
              opacity={0.42}
              style={{
                left: 0,
                right: 0,
                top: 0,
                height: 1,
                backgroundColor: palette.aura2(),
                // Still frames: where the web's static grid draws this line.
                transform: [{ translateY: line.y }],
              }}
            />
          ))}
        </View>
      ) : null}
    </>
  );
}

const EFFECTS: Record<SessionAuraEffect, () => ReactNode> = {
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
 * assistive tech and never part of anything an agent sees. Only transform and opacity move,
 * on the UI thread, while `active` (the row is near the screen) and the app is in front.
 *
 * `surface` is the color under the aura: the aura fades toward it on the left so the title
 * reads (the web's mask). `emblem` is the chat's picture, shown large and faint on the right.
 */
export const SessionAura = memo(function SessionAura({
  effect,
  tuning,
  color,
  seed,
  tone = "quiet",
  emblem,
  dark,
  surface,
  radius,
  active = true,
  list = false,
  conversation = false,
  fade = true,
  style,
}: {
  readonly effect: SessionAuraEffect;
  readonly tuning?: string | undefined;
  readonly color: string;
  /** Usually the chat's id: keeps its colors, light, bolts and stars its own. */
  readonly seed: string;
  readonly tone?: SessionAuraTone;
  /** The chat's own picture, large and faint on the right. */
  readonly emblem?: ImageSource | null;
  readonly dark: boolean;
  readonly surface: string;
  readonly radius: number;
  readonly active?: boolean;
  /** A chat list row: holds still while the look sheet is open. */
  readonly list?: boolean;
  readonly conversation?: boolean;
  /** Fade toward the surface on the left, behind the title. */
  readonly fade?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const look = useMemo(() => auraLook(seed), [seed]);
  const tune = auraTuning(tuning);
  const density = tune.density;
  const palette = useMemo(
    () => auraPalette(color, look.shade, dark, tune.accent),
    [color, look.shade, dark, tune.accent],
  );
  const cycle = (tone === "working" ? WORKING_CYCLE : 1) * look.tempo * tune.tempo;
  const { clock, still } = useAuraClock({ active, rate: 1 / cycle, list });
  const target = auraStrength(tone, dark) * tune.strength;
  // The effect arrives softly (900 ms) when a chat starts working or is opened, and eases to a
  // new strength (700 ms) when its tone changes.
  const strength = useSharedValue(still ? target : 0);
  const arrived = useRef(false);
  useEffect(() => {
    const duration = arrived.current ? 700 : 900;
    arrived.current = true;
    strength.value = still ? target : withTiming(target, { duration });
  }, [strength, target, still]);
  const size = useSharedValue({ w: 0, h: 0 });
  const [measured, setMeasured] = useState({ w: 0, h: 0 });
  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    const next = { w: Math.round(width), h: Math.round(height) };
    size.value = next;
    setMeasured((previous) => (previous.w === next.w && previous.h === next.h ? previous : next));
  };
  const scope = useMemo<AuraScope>(
    () => ({
      seed,
      density,
      look,
      palette,
      dark,
      tone,
      still,
      clock,
      strength,
      strengthTarget: target,
      size,
      width: measured.w,
      height: measured.h,
    }),
    [seed, density, look, palette, dark, tone, still, clock, strength, target, size, measured],
  );
  const Effect = EFFECTS[effect];
  return (
    <View
      pointerEvents="none"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      onLayout={onLayout}
      style={[fill, { borderRadius: radius, overflow: "hidden" }, style]}
    >
      <AuraScopeContext value={scope}>
        <Tint accent={!!tune.accent} />
        {emblem != null ? <Emblem source={emblem} /> : null}
        <Light />
        <Effect />
        {!conversation ? <Sheen /> : null}
        {!conversation ? <Rim radius={radius} /> : null}
      </AuraScopeContext>
      {conversation ? (
        <Paint
          image={`radial-gradient(100% 100% at 100% 100%, ${withAlpha(surface, 0)} ${tune.accent ? 28 : 18}%, ${withAlpha(surface, 1)} 98%)`}
        />
      ) : fade ? (
        // The web masks the aura to the right of the row (clear to 30%, .45 at 56%, full at 88%)
        // and mostly its lower half (.3 over the top third, full at 78%), so the title and the
        // status at the top right stay clear. Over a solid surface each mask is a scrim, and two
        // stacked scrims multiply exactly like the web's intersected masks.
        <>
          <Paint
            image={`linear-gradient(90deg, ${withAlpha(surface, 1)}, ${withAlpha(surface, 1)} 30%, ${withAlpha(surface, 0.55)} 56%, ${withAlpha(surface, 0)} 88%)`}
          />
          <Paint
            image={`linear-gradient(180deg, ${withAlpha(surface, 0.7)}, ${withAlpha(surface, 0.7)} 34%, ${withAlpha(surface, 0)} 78%)`}
          />
        </>
      ) : null}
    </View>
  );
});

/** `color` (hex or rgb[a]) at `alpha`. */
function withAlpha(color: string, alpha: number) {
  const hex = /^#([0-9a-f]{6})/i.exec(color)?.[1];
  if (hex) {
    const value = Number.parseInt(hex, 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color);
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  return alpha > 0.5 ? color : "transparent";
}
