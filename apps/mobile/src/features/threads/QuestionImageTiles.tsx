import type { AssetResource, EnvironmentId, UserInputImage } from "@t3tools/contracts";
import {
  questionTileAspectRatio,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { Image } from "expo-image";
import { useState } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/FilePreviewModal";
import type { FilePreviewItem } from "../../components/FilePreviewModal.types";
import { assetImageSource } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import { useMediaAssetUrl } from "../../state/useMediaAssetUrl";
import { useThreadSelection } from "../../state/use-thread-selection";
import {
  questionTileColumns,
  questionTileRows,
  splitRecommendedOptionLabel,
} from "./pendingUserInputLayout";

const TILE_ASPECT_RATIO = 16 / 10;
const REFERENCE_MAX_HEIGHT = 240;
// Smaller when the options carry pictures too: those are what he compares.
const REFERENCE_COMPACT_MAX_HEIGHT = 160;
// Tall pictures get a tall frame (questionTileAspectRatio), up to this height.
const TILE_MAX_HEIGHT = 300;

function questionImageResource(image: UserInputImage): AssetResource {
  return {
    _tag: "attachment",
    attachmentId: image.attachmentId,
    fileName: image.name,
    mimeType: image.mimeType,
  };
}

function previewItem(environmentId: EnvironmentId, image: UserInputImage): FilePreviewItem {
  const resource = questionImageResource(image);
  return {
    kind: "image",
    name: image.name,
    mimeType: image.mimeType,
    environmentId,
    resource,
    actionsSource: { environmentId, resource, name: image.name, mimeType: image.mimeType },
  };
}

/** True when the question shows its options as pictures. */
export function questionHasOptionImages(question: ThreadUserInputQuestion): boolean {
  return question.options.some((option) => option.image !== undefined);
}

/** Opens the full-screen viewer on one picture, paging through the others; render `modal`. */
export function useQuestionImageGallery(
  environmentId: EnvironmentId | null,
  images: ReadonlyArray<UserInputImage>,
) {
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const open = (image: UserInputImage) => {
    if (environmentId === null) return;
    const gallery = images.map((entry) => previewItem(environmentId, entry));
    setPreview({ ...previewItem(environmentId, image), gallery });
  };
  const modal = preview ? (
    <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
  ) : null;
  return { open, modal };
}

/** The open chat's viewer for one question's pictures. */
function useQuestionImageViewer(question: ThreadUserInputQuestion) {
  const { selectedThread } = useThreadSelection();
  const environmentId = selectedThread?.environmentId ?? null;
  const viewer = useQuestionImageGallery(environmentId, [
    ...(question.image ? [question.image] : []),
    ...question.options.flatMap((option) => (option.image ? [option.image] : [])),
  ]);
  return { environmentId, ...viewer };
}

function QuestionImage(props: {
  readonly environmentId: EnvironmentId | null;
  readonly image: UserInputImage;
  readonly contentFit: "contain";
}) {
  const resource = questionImageResource(props.image);
  const url = useMediaAssetUrl(props.environmentId, resource);
  if (props.environmentId === null || url === null) {
    return (
      <View style={StyleSheet.absoluteFill} className="items-center justify-center">
        <SymbolView
          name="photo"
          size={18}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </View>
    );
  }
  return (
    <Image
      source={assetImageSource(props.environmentId, resource, url)}
      cachePolicy="memory-disk"
      contentFit={props.contentFit}
      transition={120}
      accessible={false}
      style={StyleSheet.absoluteFill}
    />
  );
}

/** An option's label, with the agent's "(Recommended)" mark shown as a tag, as on the Mac. */
export function QuestionOptionLabel(props: {
  readonly label: string;
  readonly numberOfLines?: number;
}) {
  const parsed = splitRecommendedOptionLabel(props.label);
  return (
    <View className="flex-row flex-wrap items-center gap-1.5">
      <Text
        className="shrink font-t3-medium text-sm text-foreground"
        numberOfLines={props.numberOfLines}
      >
        {parsed.text}
      </Text>
      {parsed.recommended ? (
        <Text className="rounded bg-subtle px-1 text-xs text-foreground-muted">Recommended</Text>
      ) : null}
    </View>
  );
}

function QuestionImageTile(props: {
  readonly environmentId: EnvironmentId | null;
  readonly option: ThreadUserInputQuestion["options"][number];
  readonly multiSelect: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly frameAspectRatio: number;
  readonly onSelect: () => void;
  readonly onExpand: (image: UserInputImage) => void;
}) {
  const { option, selected } = props;
  const image = option.image;
  const description = option.description !== option.label ? option.description : undefined;
  return (
    <Pressable
      accessibilityRole={props.multiSelect ? "checkbox" : "radio"}
      accessibilityState={{ checked: selected, disabled: props.disabled }}
      accessibilityLabel={description ? `${option.label}. ${description}` : option.label}
      accessibilityHint={image ? "Touch and hold to view the picture full screen" : undefined}
      // The corner button sits inside the tile, where VoiceOver cannot reach it.
      accessibilityActions={image ? [{ name: "view", label: "View picture" }] : undefined}
      onAccessibilityAction={(event) => {
        if (image && event.nativeEvent.actionName === "view") props.onExpand(image);
      }}
      disabled={props.disabled}
      onPress={props.onSelect}
      onLongPress={image ? () => props.onExpand(image) : undefined}
      className="flex-1 overflow-hidden rounded-2xl border-continuous border border-border bg-input active:opacity-80"
    >
      <View
        className="w-full items-center justify-center border-b border-border bg-subtle"
        style={{ aspectRatio: props.frameAspectRatio, maxHeight: TILE_MAX_HEIGHT }}
      >
        {image ? (
          <QuestionImage environmentId={props.environmentId} image={image} contentFit="contain" />
        ) : (
          <Text className="text-2xs text-foreground-muted">No picture</Text>
        )}
        {image ? (
          <Pressable
            accessibilityRole="imagebutton"
            accessibilityLabel={`View ${image.name} full screen`}
            hitSlop={6}
            onPress={() => props.onExpand(image)}
            className="absolute bottom-1.5 right-1.5 size-7 items-center justify-center rounded-full border border-border bg-card-alt/90 active:opacity-70"
          >
            <SymbolView
              name="arrow.up.left.and.arrow.down.right"
              size={12}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          </Pressable>
        ) : null}
        {selected ? (
          <View
            pointerEvents="none"
            className="absolute right-2 top-2 size-[22px] items-center justify-center rounded-full bg-primary"
          >
            <SymbolView
              name="checkmark"
              size={11}
              tintColorClassName="accent-primary-foreground"
              type="monochrome"
            />
          </View>
        ) : null}
      </View>
      <View className="gap-0.5 px-2.5 py-2">
        <QuestionOptionLabel label={option.label} numberOfLines={2} />
        {description ? (
          <Text className="font-sans text-xs leading-4 text-foreground-muted" numberOfLines={2}>
            {description}
          </Text>
        ) : null}
      </View>
      {/* The ring sits over the border so selecting never shifts the tile's contents. */}
      {selected ? (
        <View
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          className="rounded-2xl border-continuous border-2 border-primary"
        />
      ) : null}
    </Pressable>
  );
}

/** The question's own picture, above its options; tapping it opens the viewer. */
export function QuestionReferenceImage(props: { readonly question: ThreadUserInputQuestion }) {
  const viewer = useQuestionImageViewer(props.question);
  const image = props.question.image;
  if (!image) return null;
  const ratio = image.width && image.height ? image.width / image.height : TILE_ASPECT_RATIO;
  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={`View ${image.name} full screen`}
        onPress={() => viewer.open(image)}
        className="w-full overflow-hidden rounded-2xl border-continuous border border-border bg-subtle active:opacity-80"
        style={{
          aspectRatio: ratio,
          maxHeight: questionHasOptionImages(props.question)
            ? REFERENCE_COMPACT_MAX_HEIGHT
            : REFERENCE_MAX_HEIGHT,
        }}
      >
        <QuestionImage environmentId={viewer.environmentId} image={image} contentFit="contain" />
      </Pressable>
      {viewer.modal}
    </>
  );
}

/** A question's options as picture tiles: tap to pick, tap the corner or hold to enlarge. */
export function QuestionImageTiles(props: {
  readonly question: ThreadUserInputQuestion;
  readonly disabled: boolean;
  readonly isSelected: (optionValue: string) => boolean;
  readonly onSelect: (optionValue: string) => void;
}) {
  const viewer = useQuestionImageViewer(props.question);
  const { width } = useWindowDimensions();
  const columns = questionTileColumns({
    optionCount: props.question.options.length,
    windowWidth: width,
  });
  const frameAspectRatio = questionTileAspectRatio(
    props.question.options.map((option) => option.image),
  );
  return (
    <View className="gap-2">
      {questionTileRows(props.question.options, columns).map((row) => (
        <View key={row.items[0]!.label} className="flex-row gap-2">
          {row.items.map((option) => {
            const optionValue = option.value ?? option.label.trim();
            return (
              <QuestionImageTile
                key={optionValue}
                environmentId={viewer.environmentId}
                option={option}
                multiSelect={props.question.multiSelect}
                selected={props.isSelected(optionValue)}
                disabled={props.disabled}
                frameAspectRatio={frameAspectRatio}
                onSelect={() => props.onSelect(optionValue)}
                onExpand={viewer.open}
              />
            );
          })}
          {row.emptyColumns > 0 ? <View style={{ flex: row.emptyColumns }} /> : null}
        </View>
      ))}
      {viewer.modal}
    </View>
  );
}

/** A card picture shown small, as in the answered history and Overview; tap to view it. */
export function QuestionImageThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly image: UserInputImage;
  /** Full width of its column, as above an Overview answer button. */
  readonly wide?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={`View ${props.image.name} full screen`}
      onPress={props.onPress}
      className={cn(
        "overflow-hidden rounded-lg border-continuous border border-border bg-subtle active:opacity-80",
        props.wide ? "h-16 w-full" : "h-12 w-[76px]",
      )}
    >
      <QuestionImage environmentId={props.environmentId} image={props.image} contentFit="contain" />
    </Pressable>
  );
}

/** Small pictures of the options an answer picked, shown in the answered history. */
export function PickedImageThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly images: ReadonlyArray<UserInputImage>;
}) {
  const viewer = useQuestionImageGallery(props.environmentId, props.images);
  if (props.images.length === 0) return null;
  return (
    <View className="ml-3 flex-row flex-wrap gap-2">
      {props.images.map((image) => (
        <QuestionImageThumbnail
          key={image.attachmentId}
          environmentId={props.environmentId}
          image={image}
          onPress={() => viewer.open(image)}
        />
      ))}
      {viewer.modal}
    </View>
  );
}
