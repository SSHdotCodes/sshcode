import { MaskedView } from "@expo/ui/community/masked-view";
import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import {
  Platform,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

/** Handlers the wrapped horizontal ScrollView takes, so the fade knows when chips run on. */
export interface TrailingFadeScrollHandlers {
  readonly onLayout: (event: LayoutChangeEvent) => void;
  readonly onContentSizeChange: (width: number, height: number) => void;
  readonly onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly scrollEventThrottle: number;
}

/** How far before the trailing edge the chips start to fade, in points. */
const FADE = 28;
/** A chip row's height before it is measured: the mask view has no height of its own. */
const ROW_HEIGHT_GUESS = 44;

/**
 * The row's height after the chips report theirs. It only grows: the chips are laid out
 * inside the mask, which can report them collapsed before it has a size of its own, and a
 * row shrunk to that height would keep them collapsed.
 */
export function trailingFadeRowHeight(current: number, contentHeight: number): number {
  return Math.max(current, contentHeight);
}

/**
 * A row of chips that scrolls under controls pinned at its trailing edge: while more chips
 * lie past that edge they fade out over its last points instead of being cut mid-chip.
 * Takes the row's remaining width.
 */
export function TrailingFadeScroll(props: {
  readonly children: (handlers: TrailingFadeScrollHandlers) => ReactNode;
  /** How far before the trailing edge the chips start to fade; 28 pt by default. */
  readonly fadeWidth?: number;
}) {
  const fade = props.fadeWidth ?? FADE;
  const gradientId = `trailing-fade-${useId().replaceAll(":", "")}`;
  const box = useRef({ width: 0, content: 0, x: 0 });
  const [width, setWidth] = useState(0);
  const [more, setMore] = useState(false);
  const [height, setHeight] = useState(ROW_HEIGHT_GUESS);
  const update = useCallback(() => {
    const { width, content, x } = box.current;
    setMore(content - x - width > 1);
  }, []);
  const handlers: TrailingFadeScrollHandlers = {
    onLayout: (event) => {
      box.current.width = event.nativeEvent.layout.width;
      setWidth(event.nativeEvent.layout.width);
      update();
    },
    onContentSizeChange: (content, contentHeight) => {
      box.current.content = content;
      setHeight((current) => trailingFadeRowHeight(current, contentHeight));
      update();
    },
    onScroll: (event) => {
      box.current.x = event.nativeEvent.contentOffset.x;
      update();
    },
    scrollEventThrottle: 16,
  };
  if (Platform.OS !== "ios") {
    return <View style={{ flex: 1, minWidth: 0 }}>{props.children(handlers)}</View>;
  }
  const fadeStart = more && width > fade ? (width - fade) / width : 1;
  return (
    <MaskedView
      style={{ flex: 1, minWidth: 0, height }}
      maskElement={
        <Svg width="100%" height="100%">
          <Defs>
            <LinearGradient id={gradientId} x1="0%" x2="100%" y1="0%" y2="0%">
              <Stop offset={fadeStart} stopColor="white" stopOpacity={1} />
              <Stop offset={1} stopColor="white" stopOpacity={more ? 0 : 1} />
            </LinearGradient>
          </Defs>
          <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
        </Svg>
      }
    >
      {props.children(handlers)}
    </MaskedView>
  );
}
