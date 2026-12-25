import { TITLE_COLORS } from "@t3tools/shared/titleLook";
import {
  SESSION_AURA_EFFECTS,
  SESSION_AURA_EFFECT_NAMES,
  resolveSessionAuraEffect,
  type SessionAuraEffect,
} from "@t3tools/shared/sessionBoxes";
import { CheckIcon, ImageUpIcon, PaletteIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { glowColor, hueAuraColor, type RowAuraBase } from "./RowAura";
import { SessionAura, type SessionAuraTone } from "./SessionAura";
import { SessionBoxPainting } from "../sessionBoxes/SessionBox";
import { SessionAvatar } from "./SessionAvatar";

export type ChatLookEffect = "auto" | "none" | SessionAuraEffect;

export type ChatLookPicture =
  | { readonly kind: "auto" }
  | { readonly kind: "topic" }
  | { readonly kind: "none" }
  | { readonly kind: "upload"; readonly file: File }
  /** The picture the user uploaded earlier, kept as is. */
  | { readonly kind: "custom"; readonly url: string | null };

export interface ChatLookValue {
  readonly effect: ChatLookEffect;
  /** "auto" or "#rrggbb". */
  readonly color: string;
  readonly picture: ChatLookPicture;
}

/** What the chat looks like now, for the dialog to start from and preview against. */
export interface ChatLookCurrent extends ChatLookValue {
  readonly suggested?: { readonly color: string; readonly effect: SessionAuraEffect } | null;
  /** The picture "auto" resolves to (a found logo or an uploaded picture), if any. */
  readonly autoPictureUrl: string | null;
  /** The shown picture's most vivid color, if it has one. */
  readonly autoPictureColor: string | null;
}

const PRESET_COLORS: readonly string[] = Object.values(TITLE_COLORS).map((pick) => pick.hex);

function Tile({
  selected,
  onSelect,
  label,
  children,
  className,
}: {
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly label: string;
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "relative isolate h-14 overflow-hidden rounded-lg bg-muted/40 text-left ring-1 ring-border transition-[box-shadow,transform] duration-150 ease-out outline-none hover:ring-foreground/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:scale-[0.98]",
        selected && "ring-2 ring-inset ring-foreground/80 hover:ring-foreground/80",
        className,
      )}
    >
      {children}
      <span className="absolute bottom-1 left-1.5 z-10 flex items-center gap-1 rounded-sm bg-background/75 px-1 text-2xs font-medium text-foreground backdrop-blur-sm">
        {selected ? <CheckIcon className="size-3" strokeWidth={3} /> : null}
        {label}
      </span>
    </button>
  );
}

/**
 * Pick a chat's picture and animated background, with every option shown live in the
 * chat's own colors. Everything here stays on the user's screens; no agent ever sees it.
 */
export function ChatLookDialog({
  title,
  seed,
  base,
  current,
  onSave,
  onClose,
}: {
  readonly title: string;
  readonly seed: string;
  readonly base: RowAuraBase;
  readonly current: ChatLookCurrent;
  readonly onSave: (next: ChatLookValue) => Promise<void>;
  readonly onClose: () => void;
}) {
  const [effect, setEffect] = useState<ChatLookEffect>(current.effect);
  const [color, setColor] = useState(current.color);
  const [picture, setPicture] = useState<ChatLookPicture>(
    current.picture.kind === "topic" ? { kind: "none" } : current.picture,
  );
  const [previewTone, setPreviewTone] = useState<SessionAuraTone>("working");
  const [saving, setSaving] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const colorInput = useRef<HTMLInputElement>(null);

  const uploadUrl = useMemo(
    () => (picture.kind === "upload" ? URL.createObjectURL(picture.file) : null),
    [picture],
  );
  useEffect(
    () => () => {
      if (uploadUrl) URL.revokeObjectURL(uploadUrl);
    },
    [uploadUrl],
  );

  // A real picture (found logo or upload); otherwise the topic icon stands in.
  const ownPictureUrl =
    picture.kind === "upload" ? uploadUrl : picture.kind === "custom" ? picture.url : null;
  const pictureUrl = ownPictureUrl ?? (picture.kind === "auto" ? current.autoPictureUrl : null);
  const showsPicture = picture.kind !== "none";
  const painting = { hue: base.hue, face: base.face, badge: null, tone: "quiet" as const };
  const autoColor =
    current.suggested?.color ??
    ((picture.kind === "auto" || picture.kind === "custom") && current.autoPictureColor
      ? glowColor(current.autoPictureColor)
      : null) ??
    hueAuraColor(base.hue);
  const shownColor = color === "auto" ? autoColor : color;
  const autoEffect =
    current.suggested?.effect ?? resolveSessionAuraEffect("auto", base.topic, seed)!;
  const shownEffect =
    effect === "auto" ? autoEffect : resolveSessionAuraEffect(effect, base.topic, seed);
  const dirty =
    effect !== current.effect ||
    color !== current.color ||
    picture.kind !== current.picture.kind ||
    picture.kind === "upload";

  const save = async () => {
    if (!dirty) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      await onSave({ effect, color, picture });
      onClose();
    } catch {
      // The caller said what went wrong; the dialog stays open to try again.
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-[34rem]">
        <DialogHeader>
          <DialogTitle>Chat look</DialogTitle>
          <DialogDescription>
            Picture and animated background for this chat. Only you see them, on every device;
            agents never do.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-5">
            {/* The row as it will look in the chat list. */}
            <div className="flex flex-col gap-2">
              <div
                data-chat-look-preview=""
                className="relative isolate h-[3.375rem] overflow-hidden rounded-lg bg-sidebar ring-1 ring-border"
              >
                {shownEffect ? (
                  <SessionAura
                    effect={shownEffect}
                    color={shownColor}
                    seed={seed}
                    tone={previewTone}
                    emblem={pictureUrl}
                  />
                ) : null}
                <div className="relative z-10 flex h-full items-center gap-2 px-3">
                  {showsPicture ? (
                    pictureUrl ? (
                      <SessionAvatar picture={pictureUrl} size={30} />
                    ) : (
                      <SessionBoxPainting box={painting} size={30} />
                    )
                  ) : null}
                  <span className="truncate text-sm font-medium text-sidebar-foreground">
                    {title}
                  </span>
                </div>
              </div>
              <div className="flex gap-1 self-end text-xs">
                {(["quiet", "working", "asking"] as const).map((tone) => (
                  <button
                    key={tone}
                    type="button"
                    aria-pressed={previewTone === tone}
                    onClick={() => setPreviewTone(tone)}
                    className={cn(
                      "rounded-md px-2 py-0.5 text-muted-foreground hover:text-foreground",
                      previewTone === tone && "bg-muted text-foreground",
                    )}
                  >
                    {tone === "quiet" ? "Idle" : tone === "working" ? "Working" : "Needs you"}
                  </button>
                ))}
              </div>
            </div>

            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold text-muted-foreground">Background</h3>
              <div className="grid grid-cols-4 gap-2">
                <Tile
                  selected={effect === "auto"}
                  onSelect={() => setEffect("auto")}
                  label={`Auto · ${SESSION_AURA_EFFECT_NAMES[autoEffect]}`}
                >
                  <SessionAura effect={autoEffect} color={shownColor} seed={seed} />
                </Tile>
                {SESSION_AURA_EFFECTS.map((id) => (
                  <Tile
                    key={id}
                    selected={effect === id}
                    onSelect={() => setEffect(id)}
                    label={SESSION_AURA_EFFECT_NAMES[id]}
                  >
                    <SessionAura effect={id} color={shownColor} seed={seed} />
                  </Tile>
                ))}
                <Tile
                  selected={effect === "none"}
                  onSelect={() => setEffect("none")}
                  label="None"
                />
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold text-muted-foreground">Color</h3>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={color === "auto"}
                  onClick={() => setColor("auto")}
                  className={cn(
                    "mr-1 flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs ring-1 ring-border hover:ring-foreground/30",
                    color === "auto" && "ring-2 ring-foreground/80",
                  )}
                >
                  <span className="size-3.5 rounded-full" style={{ background: autoColor }} />
                  Auto
                </button>
                {PRESET_COLORS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    aria-label={`Color ${preset}`}
                    aria-pressed={color === preset}
                    onClick={() => setColor(preset)}
                    className={cn(
                      // Outlines, not rings: the glow below is an inline box-shadow, which
                      // would replace a ring's. The hairline keeps the white swatch visible
                      // on a light dialog; a picked swatch gets a strong edge with a band of
                      // the dialog's color inside it, which reads on any fill.
                      "size-6 rounded-full outline -outline-offset-1 outline-foreground/15 transition-transform hover:scale-110",
                      color === preset && "outline-2 -outline-offset-2 outline-foreground/80",
                    )}
                    style={{
                      background: preset,
                      boxShadow:
                        color === preset
                          ? `inset 0 0 0 4px var(--color-background), 0 0 10px ${preset}66`
                          : `0 0 10px ${preset}66`,
                    }}
                  />
                ))}
                <button
                  type="button"
                  aria-label="Any color"
                  onClick={() => colorInput.current?.click()}
                  className={cn(
                    "flex size-6 items-center justify-center rounded-full ring-1 ring-border hover:ring-foreground/30",
                    color !== "auto" &&
                      !PRESET_COLORS.includes(color) &&
                      "ring-2 ring-foreground/80 ring-offset-2 ring-offset-background",
                  )}
                  style={
                    color !== "auto" && !PRESET_COLORS.includes(color)
                      ? { background: color }
                      : undefined
                  }
                >
                  <PaletteIcon className="size-3.5" />
                </button>
                <input
                  ref={colorInput}
                  type="color"
                  // The palette button beside it opens it and says what it is for.
                  aria-hidden
                  className="sr-only"
                  tabIndex={-1}
                  value={color === "auto" ? "#35e07a" : color}
                  onChange={(event) => setColor(event.target.value.toLowerCase())}
                />
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold text-muted-foreground">Picture</h3>
              <div className="grid grid-cols-3 gap-2">
                <Tile
                  selected={picture.kind === "auto"}
                  onSelect={() => setPicture({ kind: "auto" })}
                  label={current.autoPictureUrl ? "Project logo" : "Auto · icon"}
                >
                  <span className="absolute top-2 right-2">
                    {current.autoPictureUrl ? (
                      <SessionAvatar picture={current.autoPictureUrl} size={30} />
                    ) : (
                      <SessionBoxPainting box={painting} size={30} />
                    )}
                  </span>
                </Tile>
                <Tile
                  selected={picture.kind === "upload" || picture.kind === "custom"}
                  onSelect={() => fileInput.current?.click()}
                  label={ownPictureUrl ? "Yours · change" : "Upload…"}
                >
                  {ownPictureUrl ? (
                    <img
                      alt=""
                      src={ownPictureUrl}
                      className="absolute top-1.5 right-1.5 size-8 rounded object-contain"
                    />
                  ) : (
                    <ImageUpIcon className="absolute top-2 right-2 size-5 text-muted-foreground" />
                  )}
                </Tile>
                <Tile
                  selected={picture.kind === "none"}
                  onSelect={() => setPicture({ kind: "none" })}
                  label="None"
                />
              </div>
              <input
                ref={fileInput}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                aria-hidden
                className="sr-only"
                tabIndex={-1}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) setPicture({ kind: "upload", file });
                }}
              />
            </section>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            className="sm:mr-auto"
            disabled={saving}
            onClick={() => {
              setEffect("auto");
              setColor("auto");
              setPicture({ kind: "auto" });
            }}
          >
            Reset to auto
          </Button>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void save()} disabled={saving}>
            Save
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
