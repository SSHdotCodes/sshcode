"use client";

import { PaletteIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { hexToHsv, hsvToHex, type HsvColor } from "../../lib/color";
import { ColorHueSlider, ColorSaturationValuePlane } from "../ui/color-picker";
import { Input } from "../ui/input";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { normalizeProviderAccentColor } from "../../providerInstances";

const FALLBACK_ACCENT_COLOR = "#2563eb";

type AccentColorCommitResult = void | boolean | Promise<void | boolean>;

function ProviderCustomColorPanel(props: {
  readonly value: string;
  readonly onCommit: (value: string) => AccentColorCommitResult;
}) {
  const { onCommit, value } = props;
  const [hsvState, setHsvState] = useState<{ readonly hex: string; readonly hsv: HsvColor }>(
    () => ({ hex: value, hsv: hexToHsv(value) }),
  );
  const hsv = hsvState.hex === value ? hsvState.hsv : hexToHsv(value);
  const currentColor = hsvToHex(hsv.h, hsv.s, hsv.v);
  const [hexDraft, setHexDraft] = useState<string | null>(null);

  const commitHsv = useCallback(
    (nextHsv: HsvColor) => {
      const nextHex = hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v);
      setHsvState({ hex: nextHex, hsv: nextHsv });
      void onCommit(nextHex);
    },
    [onCommit],
  );

  return (
    <div className="w-56 bg-popover">
      <ColorSaturationValuePlane
        label="Accent color"
        value={hsv}
        onChange={commitHsv}
        variant="edge"
      />
      <div className="grid gap-3 p-3">
        <ColorHueSlider
          label="Accent color hue"
          value={hsv.h}
          onChange={(h) => commitHsv({ ...hsv, h })}
        />
        <Input
          nativeInput
          size="compact"
          value={hexDraft ?? currentColor}
          onChange={(event) => {
            const nextColor = event.currentTarget.value;
            setHexDraft(nextColor);
            if (!/^#[\da-f]{6}$/i.test(nextColor)) return;
            const normalized = nextColor.toLowerCase();
            setHsvState({ hex: normalized, hsv: hexToHsv(normalized) });
            void onCommit(normalized);
          }}
          onBlur={() => setHexDraft(null)}
          font="mono"
          aria-label="Custom hex accent color"
          spellCheck={false}
        />
      </div>
    </div>
  );
}

function ProviderCustomColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onCommit: (value: string) => AccentColorCommitResult;
  readonly onClear: () => void;
}) {
  const normalized = normalizeProviderAccentColor(props.value);

  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant={normalized ? "ghost-muted" : "outline"}
                  style={normalized ? { backgroundColor: normalized } : undefined}
                  aria-label={`${normalized ? "Change" : "Add"} accent color for ${props.displayName}`}
                >
                  {normalized ? (
                    <span className="sr-only">Change accent color</span>
                  ) : (
                    <PaletteIcon aria-hidden />
                  )}
                </Button>
              }
            />
          }
        />
        <TooltipPopup>{normalized ? "Change accent color" : "Add accent color"}</TooltipPopup>
      </Tooltip>
      <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
        <ProviderCustomColorPanel
          value={normalized ?? FALLBACK_ACCENT_COLOR}
          onCommit={props.onCommit}
        />
        {normalized ? (
          <div className="border-t border-border/60 p-1">
            <PopoverClose
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="ghost-muted"
                  className="w-full justify-start"
                  onClick={props.onClear}
                >
                  <XIcon className="size-3.5" aria-hidden />
                  Clear color
                </Button>
              }
            />
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

export function ProviderAccentColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onCommit: (value: string) => AccentColorCommitResult;
  readonly description?: string;
  readonly commitDelayMs?: number;
  /** `inline` renders only the swatch row, for callers that supply their own label. */
  readonly layout?: "stacked" | "inline";
}) {
  const {
    commitDelayMs = 0,
    description,
    displayName,
    layout = "stacked",
    onCommit,
    value,
  } = props;
  const [optimisticValue, setOptimisticValue] = useState(() => value ?? "");
  const commitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCommitRef = useRef<string | null>(null);
  const commitVersionRef = useRef(0);
  const committedValueRef = useRef(value ?? "");
  const mountedRef = useRef(true);
  const onCommitRef = useRef(onCommit);

  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    committedValueRef.current = value ?? "";
    if (pendingCommitRef.current !== null) return;
    setOptimisticValue(value ?? "");
  }, [value]);

  const dispatchCommit = useCallback((nextValue: string, version: number) => {
    const revertIfCurrent = () => {
      if (
        !mountedRef.current ||
        commitVersionRef.current !== version ||
        pendingCommitRef.current !== null
      ) {
        return;
      }
      setOptimisticValue(committedValueRef.current);
    };
    try {
      const outcome = onCommitRef.current(nextValue);
      if (outcome === false) {
        revertIfCurrent();
        return;
      }
      if (outcome && typeof (outcome as PromiseLike<void | boolean>).then === "function") {
        void Promise.resolve(outcome).then(
          (saved) => {
            if (saved === false) revertIfCurrent();
          },
          () => revertIfCurrent(),
        );
      }
    } catch {
      revertIfCurrent();
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (commitTimeoutRef.current !== null) {
        clearTimeout(commitTimeoutRef.current);
      }
      const pendingCommit = pendingCommitRef.current;
      if (pendingCommit !== null) {
        pendingCommitRef.current = null;
        void onCommitRef.current(pendingCommit);
      }
    };
  }, []);

  const commitAccentColor = useCallback(
    (nextRaw: string) => {
      const normalizedValue = normalizeProviderAccentColor(nextRaw) ?? "";
      const version = ++commitVersionRef.current;
      setOptimisticValue(normalizedValue);

      if (commitDelayMs <= 0) {
        pendingCommitRef.current = null;
        if (commitTimeoutRef.current !== null) {
          clearTimeout(commitTimeoutRef.current);
          commitTimeoutRef.current = null;
        }
        dispatchCommit(normalizedValue, version);
        return;
      }

      pendingCommitRef.current = normalizedValue;
      if (commitTimeoutRef.current !== null) {
        clearTimeout(commitTimeoutRef.current);
      }
      commitTimeoutRef.current = setTimeout(() => {
        commitTimeoutRef.current = null;
        const pendingCommit = pendingCommitRef.current;
        pendingCommitRef.current = null;
        if (pendingCommit !== null) {
          dispatchCommit(pendingCommit, version);
        }
      }, commitDelayMs);
    },
    [commitDelayMs, dispatchCommit],
  );

  const normalized = normalizeProviderAccentColor(optimisticValue);
  const picker = (
    <ProviderCustomColorPicker
      displayName={displayName}
      value={normalized}
      onCommit={commitAccentColor}
      onClear={() => commitAccentColor("")}
    />
  );

  if (layout === "inline") {
    return picker;
  }

  return (
    <div className="grid gap-2">
      <span className="text-xs font-medium text-foreground">Accent color</span>
      {picker}
      {description ? <span className="text-xs text-muted-foreground">{description}</span> : null}
    </div>
  );
}
