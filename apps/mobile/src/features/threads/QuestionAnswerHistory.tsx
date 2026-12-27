import type {
  EnvironmentId,
  UserInputAttachmentAnswerPayload,
  UserInputAttachments,
} from "@t3tools/contracts";
import { Image } from "expo-image";
import type { ReactNode } from "react";
import { Linking, Pressable, View } from "react-native";
import { getQuestionAnswerText } from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { useMediaAssetUrl } from "../../state/useMediaAssetUrl";
import { PickedImageThumbnails } from "./QuestionImageTiles";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useMediaAssetUrl(props.environmentId, resource);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void Linking.openURL(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  answer: UserInputAttachmentAnswerPayload;
  renderText?: (text: string) => ReactNode;
}) {
  return (
    <View className="gap-2">
      {[
        ...new Set([
          ...Object.keys(props.answer.questionTextById ?? {}),
          ...Object.keys(props.answer.answers),
          ...Object.keys(props.answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const questionText = props.answer.questionTextById?.[questionId];
        const answerText = getQuestionAnswerText(props.answer.answers[questionId]);
        return (
          <View key={questionId} className="gap-1">
            {questionText ? (
              props.renderText ? (
                props.renderText(questionText)
              ) : (
                <Text className="text-sm text-foreground-muted">{questionText}</Text>
              )
            ) : null}
            {answerText ? (
              props.renderText ? (
                <View className="ml-3">{props.renderText(answerText)}</View>
              ) : (
                <Text className="ml-3 text-sm text-foreground-muted">{answerText}</Text>
              )
            ) : null}
            <PickedImageThumbnails
              environmentId={props.environmentId}
              images={props.answer.pickedImagesByQuestionId?.[questionId] ?? []}
            />
            {(props.answer.attachmentsByQuestionId[questionId] ?? []).map((attachment) => (
              <AnswerFile
                key={attachment.id}
                environmentId={props.environmentId}
                attachment={attachment}
              />
            ))}
          </View>
        );
      })}
    </View>
  );
}
