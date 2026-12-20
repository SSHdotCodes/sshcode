import { TITLE_COLORS } from "@t3tools/shared/titleLook";
import {
  SESSION_AURA_EFFECTS,
  SESSION_AURA_EFFECT_NAMES,
  resolveSessionAuraEffect,
  type SessionAuraEffect,
} from "@t3tools/shared/sessionBoxes";
import type { SessionBoxPresentation } from "@t3tools/client-runtime/state/session-boxes";
import { Image } from "expo-image";
import { type ReactNode, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { MaterialButton } from "../../components/MaterialButton";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { NativeSheetContent } from "../../native/NativeSheetContent";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { useThreadAppearance } from "../../state/threadAppearance";
import { AnyColorPicker } from "./AnyColorPicker";
import { auraSwatch, glowColor, hueAuraColor } from "./auraColors";
import { useHoldListAuras } from "./auraMotion";
import { auraTextShadow } from "./auraTextShadow";
import { SessionBoxPainting } from "../sessionBoxes/SessionBoxTile";
import { RowAura } from "./RowAura";
import type { RowAuraBase, SessionAuraTone } from "./rowAuraLook";
import { SessionAvatar } from "./SessionAvatar";

type ChatLook = ReturnType<typeof useThreadAppearance>;
type ChatBackgroundEffect = "auto" | "none" | SessionAuraEffect;

const PRESET_COLORS: readonly string[] = Object.values(TITLE_COLORS).map((pick) => pick.hex);

const TONES = [
  { tone: "quiet", label: "Idle" },
  { tone: "working", label: "Working" },
  { tone: "asking", label: "Needs you" },
] as const;

type PictureChoice =
  | { readonly kind: "auto" | "none" }
  | { readonly kind: "upload"; readonly base64: string; readonly previewUri: string }
  /** The picture the user uploaded earlier, kept as is. */
  | { readonly kind: "custom"; readonly url: string | null };

const TILE_RADIUS = 10;
const GLYPH_CORNER = { position: "absolute", top: 7, right: 7 } as const;

function Tile(props: {
  readonly selected: boolean;
  readonly label: string;
  readonly onPress: () => void;
  readonly surface: string;
  readonly children?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "h-16 flex-1 overflow-hidden active:opacity-80",
        props.selected ? "border-2 border-foreground" : "border border-border",
      )}
      style={{
        borderRadius: TILE_RADIUS,
        backgroundColor: props.surface,
        borderCurve: "continuous",
      }}
    >
      {props.children}
      <View className="absolute bottom-1 left-1.5 flex-row items-center gap-1">
        {props.selected ? (
          <SymbolView name="checkmark" size={10} tintColorClassName="accent-foreground" />
        ) : null}
        <Text
          numberOfLines={1}
          className="text-[11px] font-t3-medium text-foreground"
          style={{ textShadowColor: props.surface, textShadowRadius: 3 }}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

/** Lays tiles out in rows of `columns`, padding the last row so tiles keep one width. */
function TileGrid({
  columns,
  children,
}: {
  readonly columns: number;
  readonly children: ReactNode[];
}) {
  const rows: ReactNode[][] = [];
  for (let at = 0; at < children.length; at += columns) rows.push(children.slice(at, at + columns));
  return (
    <View className="gap-2">
      {rows.map((row, index) => (
        <View key={index} className="flex-row gap-2">
          {row}
          {Array.from({ length: columns - row.length }, (_, pad) => (
            <View key={`pad-${pad}`} className="flex-1" />
          ))}
        </View>
      ))}
    </View>
  );
}

async function pickPicture(): Promise<PictureChoice | null> {
  const picker = await import("expo-image-picker");
  const result = await picker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsEditing: true,
    aspect: [1, 1],
    quality: 1,
  });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return null;
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  const context = ImageManipulator.manipulate(asset.uri);
  try {
    // Small enough for any list and well under the 1 MB limit; PNG keeps a logo's transparency.
    const image = await context.resize({ width: 256 }).renderAsync();
    try {
      const saved = await image.saveAsync({ format: SaveFormat.PNG, base64: true });
      if (!saved.base64) throw new Error("Could not read that picture.");
      return { kind: "upload", base64: saved.base64, previewUri: saved.uri };
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

/**
 * Pick a chat's picture and animated background, every option shown live in the chat's own
 * colors (the web's Change look dialog). Only the user sees these, on every device; agents
 * never do.
 */
export function ChatLookSheet(props: {
  readonly title: string;
  readonly seed: string;
  readonly base: RowAuraBase;
  /** The chat's painting, shown when it has no real picture. */
  readonly painting: SessionBoxPresentation;
  readonly look: ChatLook;
  readonly onClose: () => void;
}) {
  useHoldListAuras();
  const theme = useUniwindTheme();
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const surface = theme["--color-card"];
  const current = props.look;
  const [effect, setEffect] = useState<ChatBackgroundEffect>(current.background.effect);
  const [color, setColor] = useState<string>(current.background.color);
  const setting = current.pictureSetting;
  const shownUrl = current.rowAuraProps.picture;
  // The retired "topic" choice reads as None, as on the web.
  const [initialPicture] = useState<PictureChoice>(() =>
    setting.kind === "image"
      ? { kind: "custom", url: shownUrl }
      : { kind: setting.kind === "auto" ? "auto" : "none" },
  );
  const [picture, setPicture] = useState(initialPicture);
  const [previewTone, setPreviewTone] = useState<SessionAuraTone>("working");
  const [saving, setSaving] = useState(false);

  // "Auto" is a found logo when there is one; the picture's color is brightened to glow.
  const autoPictureUrl = setting.kind === "auto" ? shownUrl : null;
  const pictureColor =
    setting.kind === "none" || setting.kind === "topic" || current.picture.kind !== "image"
      ? null
      : (current.picture.color ?? null);
  // A real picture (found logo or upload); otherwise the chat's painting stands in.
  const ownPictureUrl =
    picture.kind === "upload" ? picture.previewUri : picture.kind === "custom" ? picture.url : null;
  const pictureUrl = ownPictureUrl ?? (picture.kind === "auto" ? autoPictureUrl : null);
  const showPicture = picture.kind !== "none";
  const autoColor =
    current.suggestedBackground?.color ??
    ((picture.kind === "auto" || picture.kind === "custom") && pictureColor
      ? glowColor(pictureColor)
      : hueAuraColor(props.base.hue));
  const shownColor = color === "auto" ? autoColor : color;
  const autoEffect =
    current.suggestedBackground?.effect ??
    resolveSessionAuraEffect("auto", props.base.topic, props.seed)!;
  const tileLook = { effectSetting: effect, color: shownColor, showEmblem: false };
  const backgroundDirty =
    effect !== current.background.effect || color !== current.background.color;
  const pictureDirty = picture !== initialPicture;

  const save = async () => {
    if (!backgroundDirty && !pictureDirty) {
      props.onClose();
      return;
    }
    setSaving(true);
    try {
      if (backgroundDirty) {
        await current.setThreadBackground(
          effect === "auto" && color === "auto" ? null : { effect, color },
        );
      }
      if (picture.kind === "upload") {
        await current.setThreadPicture({ kind: "upload", base64: picture.base64 });
      } else if (picture.kind !== "custom" && picture.kind !== initialPicture.kind) {
        if (picture.kind === "auto") await current.clearThreadPicture();
        else await current.setThreadPicture({ kind: picture.kind });
      }
      props.onClose();
    } catch (cause) {
      Alert.alert("Couldn’t save the look", cause instanceof Error ? cause.message : "Try again.");
    } finally {
      setSaving(false);
    }
  };

  const choosePicture = async () => {
    try {
      const picked = await pickPicture();
      if (picked) setPicture(picked);
    } catch (cause) {
      Alert.alert(
        "Couldn’t use that picture",
        cause instanceof Error ? cause.message : "Try again.",
      );
    }
  };

  // The sheet shows the painting at rest, without what the chat is doing now.
  const painting = { ...props.painting, badge: null };
  const pictureAt = (url: string | null, size: number) =>
    url ? (
      <SessionAvatar picture={url} size={size} dark={dark} />
    ) : (
      <SessionBoxPainting box={painting} size={size} />
    );
  const presetPicked = color !== "auto" && PRESET_COLORS.includes(color);

  return (
    <Modal
      animationType="slide"
      presentationStyle="pageSheet"
      allowSwipeDismissal={!saving}
      onRequestClose={() => {
        if (!saving) props.onClose();
      }}
    >
      <View className="flex-1 bg-sheet">
        {/* A full-width sheet on the folded Duo reaches under the status capsule: keep Cancel and the text clear of it. */}
        <NativeSheetContent>
          <View className="flex-row items-center justify-between gap-3 px-5 pt-3 pb-2">
            <Text
              accessibilityRole="header"
              className="min-w-0 flex-1 text-xl font-t3-semibold text-foreground"
            >
              Chat look
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={saving}
              onPress={props.onClose}
              className="justify-center active:opacity-60"
              style={{ minHeight: 44, minWidth: 44 }}
            >
              <Text className="text-base text-foreground">Cancel</Text>
            </Pressable>
          </View>
          <ScrollView className="flex-1" contentContainerClassName="gap-5 px-5 pb-12 pt-1">
            <Text className="text-sm text-foreground-muted">
              Picture and animated background for this chat. Only you see them, on every device;
              agents never do.
            </Text>

            {/* The row as it will look in the chat list. */}
            <View className="gap-2">
              <View
                className="h-[62px] flex-row items-center gap-3 overflow-hidden border border-border px-3"
                style={{
                  borderRadius: 14,
                  backgroundColor: theme["--color-screen"],
                  borderCurve: "continuous",
                }}
              >
                <RowAura
                  base={props.base}
                  seed={props.seed}
                  tone={previewTone}
                  look={{
                    effectSetting: effect === "auto" ? autoEffect : effect,
                    color: shownColor,
                    picture: pictureUrl,
                    showEmblem: showPicture,
                  }}
                  surface={theme["--color-screen"]}
                  radius={14}
                  active
                  list={false}
                />
                {showPicture ? pictureAt(pictureUrl, 36) : null}
                <Text
                  numberOfLines={1}
                  className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
                  style={auraTextShadow(dark)}
                >
                  {props.title}
                </Text>
              </View>
              <View className="flex-row gap-1 self-end">
                {TONES.map((option) => (
                  <Pressable
                    key={option.tone}
                    accessibilityRole="button"
                    accessibilityState={{ selected: previewTone === option.tone }}
                    onPress={() => setPreviewTone(option.tone)}
                    className={cn(
                      "rounded-lg px-2.5 py-1 active:opacity-70",
                      previewTone === option.tone && "bg-subtle-strong",
                    )}
                  >
                    <Text
                      className={cn(
                        "text-xs",
                        previewTone === option.tone ? "text-foreground" : "text-foreground-muted",
                      )}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            <View className="gap-2">
              <Text className="text-xs font-t3-semibold text-foreground-muted">Background</Text>
              <TileGrid columns={3}>
                {[
                  <Tile
                    key="auto"
                    selected={effect === "auto"}
                    label={`Auto · ${SESSION_AURA_EFFECT_NAMES[autoEffect]}`}
                    surface={surface}
                    onPress={() => setEffect("auto")}
                  >
                    <RowAura
                      base={props.base}
                      seed={props.seed}
                      tone="quiet"
                      look={{ ...tileLook, effectSetting: autoEffect }}
                      surface={surface}
                      radius={TILE_RADIUS}
                      active
                      list={false}
                    />
                  </Tile>,
                  ...SESSION_AURA_EFFECTS.map((id) => (
                    <Tile
                      key={id}
                      selected={effect === id}
                      label={SESSION_AURA_EFFECT_NAMES[id]}
                      surface={surface}
                      onPress={() => setEffect(id)}
                    >
                      <RowAura
                        base={props.base}
                        seed={props.seed}
                        tone="quiet"
                        look={{ ...tileLook, effectSetting: id }}
                        surface={surface}
                        radius={TILE_RADIUS}
                        active
                        list={false}
                      />
                    </Tile>
                  )),
                  <Tile
                    key="none"
                    selected={effect === "none"}
                    label="None"
                    surface={surface}
                    onPress={() => setEffect("none")}
                  />,
                ]}
              </TileGrid>
            </View>

            <View className="gap-2">
              <Text className="text-xs font-t3-semibold text-foreground-muted">Color</Text>
              <View className="flex-row flex-wrap items-center gap-2">
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: color === "auto" }}
                  onPress={() => setColor("auto")}
                  className={cn(
                    "h-8 flex-row items-center gap-1.5 rounded-full px-3 active:opacity-70",
                    color === "auto" ? "border-2 border-foreground" : "border border-border",
                  )}
                >
                  <View
                    style={{
                      width: 14,
                      height: 14,
                      borderRadius: 7,
                      backgroundColor: auraSwatch(autoColor),
                    }}
                  />
                  <Text className="text-xs text-foreground">Auto</Text>
                </Pressable>
                {PRESET_COLORS.map((preset) => (
                  <Pressable
                    key={preset}
                    accessibilityRole="button"
                    accessibilityLabel={`Color ${preset}`}
                    accessibilityState={{ selected: color === preset }}
                    onPress={() => setColor(preset)}
                    className={cn(
                      "size-8 items-center justify-center rounded-full active:opacity-70",
                      color === preset && "border-2 border-foreground",
                    )}
                  >
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        backgroundColor: preset,
                        boxShadow: `0 0 8px ${preset}66`,
                      }}
                    />
                  </Pressable>
                ))}
                <View
                  className={cn(
                    "size-8 items-center justify-center rounded-full",
                    color !== "auto" && !presetPicked && "border-2 border-foreground",
                  )}
                >
                  <AnyColorPicker
                    value={color === "auto" ? auraSwatchHex(autoColor) : color}
                    onChange={setColor}
                    dark={dark}
                  />
                </View>
              </View>
            </View>

            <View className="gap-2">
              <Text className="text-xs font-t3-semibold text-foreground-muted">Picture</Text>
              <TileGrid columns={3}>
                {[
                  <Tile
                    key="auto"
                    selected={picture.kind === "auto"}
                    label={autoPictureUrl ? "Project logo" : "Auto · icon"}
                    surface={surface}
                    onPress={() => setPicture({ kind: "auto" })}
                  >
                    <View style={GLYPH_CORNER}>{pictureAt(autoPictureUrl, 30)}</View>
                  </Tile>,
                  <Tile
                    key="upload"
                    selected={picture.kind === "upload" || picture.kind === "custom"}
                    label={ownPictureUrl ? "Yours · change" : "Upload…"}
                    surface={surface}
                    onPress={() => void choosePicture()}
                  >
                    {ownPictureUrl ? (
                      <Image
                        source={{ uri: ownPictureUrl }}
                        style={[GLYPH_CORNER, { width: 30, height: 30, borderRadius: 6 }]}
                        contentFit="contain"
                        accessible={false}
                      />
                    ) : (
                      <View style={GLYPH_CORNER}>
                        <SymbolView
                          name="photo"
                          size={20}
                          tintColorClassName="accent-foreground-muted"
                        />
                      </View>
                    )}
                  </Tile>,
                  <Tile
                    key="none"
                    selected={picture.kind === "none"}
                    label="None"
                    surface={surface}
                    onPress={() => setPicture({ kind: "none" })}
                  />,
                ]}
              </TileGrid>
            </View>

            <View className="flex-row gap-3">
              <View className="flex-1">
                <MaterialButton
                  label="Reset to auto"
                  fullWidth
                  disabled={saving}
                  onPress={() => {
                    setEffect("auto");
                    setColor("auto");
                    setPicture({ kind: "auto" });
                  }}
                />
              </View>
              <View className="flex-1">
                <MaterialButton
                  label={saving ? "Saving…" : "Save"}
                  tone="primary"
                  fullWidth
                  disabled={saving || !current.canEdit}
                  onPress={() => void save()}
                />
              </View>
            </View>
          </ScrollView>
        </NativeSheetContent>
      </View>
    </Modal>
  );
}

/** The system color well needs a hex color to start from. */
function auraSwatchHex(color: string) {
  const match = /rgb\((\d+), (\d+), (\d+)\)/.exec(auraSwatch(color));
  if (!match) return "#35e07a";
  return `#${[match[1], match[2], match[3]].map((channel) => Number(channel).toString(16).padStart(2, "0")).join("")}`;
}
