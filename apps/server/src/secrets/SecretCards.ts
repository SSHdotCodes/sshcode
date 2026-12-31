import {
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  secretNames,
  TurnItemId,
  type ApiKeyRequest,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import { stripInvisibleAndBidiSingleLine } from "@t3tools/shared/guestPrompt";
import * as Equal from "effect/Equal";

import { decodeRequestPart, encodeRequestPart } from "../orchestration-v2/taskReference.ts";

export type SecretCard = Extract<OrchestrationV2TurnItem, { type: "secret_request" }>;

/** One card per chat and clientRequestId, so a retry finds the card it made. */
export const secretCardId = (threadId: ThreadId, clientRequestId: string, apiKey: boolean) =>
  TurnItemId.make(
    `${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}${apiKey ? "api-key:" : ""}${encodeRequestPart(threadId)}:${encodeRequestPart(clientRequestId)}`,
  );

/** The clientRequestId a card was asked with. */
export const secretCardRequestId = (turnItemId: string) =>
  decodeRequestPart(turnItemId.slice(turnItemId.lastIndexOf(":") + 1));

/**
 * An agent's text for a card, on one line and at most `max` characters. The owner decides by it, so
 * it may not hide or reorder anything. Shortened instead of refused, so the request still works.
 */
export function cardText(text: string, max: number) {
  const cleaned = stripInvisibleAndBidiSingleLine(text.replace(/\s+/g, " "))
    .replace(/(?<=\p{Script=Latin})[\u200c\u200d]+(?=\p{Script=Latin})/gu, "")
    .trim();
  const line = [...cleaned];
  return line.length <= max
    ? line.join("")
    : `${line
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
}

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, "");
/** A label's own words, and those it adds in brackets besides a name it already spells out. */
const splitLabel = (label: string, names: readonly string[]) => {
  const asides: string[] = [];
  const title = label.replace(/[([]([^()[\]]*)[)\]]/g, (_, aside: string) => {
    asides.push(squash(names.reduce((text, name) => text.replaceAll(name, ""), aside)));
    return " ";
  });
  return { title: squash(title), aside: asides.filter(Boolean).join() };
};
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name) => b.includes(name));

function sameLabel(a: string, b: string) {
  const [first, second] = [secretNames(a), secretNames(b)];
  const [one, two] = [splitLabel(a, first), splitLabel(b, second)];
  // "Token (staging)" and "Token (production)" may be two secrets; "Token" is either one.
  if (one.aside && two.aside && one.aside !== two.aside) return false;
  return first.length > 0 && second.length > 0 ? sameSet(first, second) : one.title === two.title;
}

/** The end of a connect request is not part of what it asks for. */
const askedConnection = ({ connect }: ApiKeyRequest) =>
  connect && { keyId: connect.keyId, connection: connect.connection };
type Asked = Pick<SecretCard, "label" | "fields" | "apiKey">;
/**
 * Whether two cards of one chat ask for the same thing. Anything unsure is not the same: a second
 * card costs the owner a paste, a wrong match hands an agent the wrong secret.
 */
export function sameSecretCard(a: Asked, b: Asked) {
  if (a.apiKey || b.apiKey) {
    if (a.apiKey?.connect || b.apiKey?.connect)
      return (
        !!a.apiKey &&
        !!b.apiKey &&
        Equal.equals(askedConnection(a.apiKey), askedConnection(b.apiKey))
      );
    if (a.apiKey?.access || b.apiKey?.access)
      return (
        Equal.equals(a.apiKey?.access?.keys, b.apiKey?.access?.keys) &&
        Equal.equals(a.apiKey?.access?.repo, b.apiKey?.access?.repo)
      );
    return (
      a.apiKey?.name === b.apiKey?.name &&
      a.apiKey?.provider === b.apiKey?.provider &&
      a.apiKey?.savedId === b.apiKey?.savedId
    );
  }
  const parts = (asked: Asked) => asked.fields?.map((field) => squash(field.label));
  return Equal.equals(parts(a), parts(b)) && sameLabel(a.label, b.label);
}
