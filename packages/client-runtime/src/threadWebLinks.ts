import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { inlineCodeUrlHref } from "@t3tools/shared/markdownLinks";
import { CHAT_MARKDOWN_REMARK_PLUGINS } from "@t3tools/shared/markdownPipeline";
import * as DateTime from "effect/DateTime";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { TimelineJumpTarget } from "./state/threadSearch.ts";

type Projection = Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "messages">;

/** A web address someone wrote in a chat, at its newest place. */
export interface ThreadWebLink {
  /** The address as browsers read it, which tells one link from another. */
  readonly key: string;
  readonly url: string;
  /** The words it was linked with, or null when only the address was written. */
  readonly label: string | null;
  readonly byUser: boolean;
  readonly at: number;
  /** Where the chat shows it. */
  readonly target: TimelineJumpTarget;
}

const parser = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
const MAY_HAVE_LINK = /https?:\\?\/|www\./i;

interface MarkdownNode {
  readonly type: string;
  readonly url?: string | null;
  readonly value?: string;
  readonly alt?: string | null;
  readonly identifier?: string;
  readonly children?: ReadonlyArray<MarkdownNode>;
}
interface FoundLink {
  readonly url: string;
  readonly label: string | null;
}

const textOf = (node: MarkdownNode): string =>
  node.children ? node.children.map(textOf).join("") : (node.value ?? node.alt ?? "");

/** An address without what every address has: `github.com/acme/app` for `https://github.com/acme/app/`. */
export function shortWebAddress(url: string): string {
  return url.replace(/^https?:\/\/(?:www\.)?/iu, "").replace(/\/$/u, "");
}

// eslint-disable-next-line no-control-regex -- strip control characters that break CommonMark link destinations
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu;

/** The links a message shows, read the way the chat reads it. Code blocks are no links. */
function linksIn(markdown: string): ReadonlyArray<FoundLink> {
  if (!MAY_HAVE_LINK.test(markdown)) return [];
  const root = parser.runSync(parser.parse(markdown)) as MarkdownNode;
  const found: FoundLink[] = [];
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MarkdownNode) => {
    if (node.type === "definition" && node.identifier && node.url)
      definitions.set(node.identifier.toLowerCase(), node.url);
    node.children?.forEach(collectDefinitions);
  };
  collectDefinitions(root);
  const add = (rawUrl: string | null | undefined, words: string) => {
    const url = rawUrl?.replace(ASCII_CONTROL_CHARS, "");
    if (!url || !/^https?:\/\//iu.test(url)) return;
    const label = words.replace(/\s+/gu, " ").trim();
    const own = label === "" || shortWebAddress(label) === shortWebAddress(url);
    found.push({ url, label: own ? null : label });
  };
  const visit = (node: MarkdownNode) => {
    if (node.type === "link") return add(node.url, textOf(node));
    if (node.type === "linkReference")
      return add(definitions.get(node.identifier?.toLowerCase() ?? ""), textOf(node));
    if (node.type === "inlineCode") return add(inlineCodeUrlHref(node.value ?? ""), "");
    node.children?.forEach(visit);
  };
  visit(root);
  return found;
}

/** By message, so a list that is open while an answer streams reads only that answer again. */
const linksByMessage = new WeakMap<object, ReadonlyArray<FoundLink>>();

/** Every web address in a chat's messages, newest first and each one once. */
export function threadWebLinks({
  visibleTurnItems: rows,
  messages,
}: Projection): ReadonlyArray<ThreadWebLink> {
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const links = new Map<string, ThreadWebLink>();
  for (let index = rows.length - 1; index >= 0; index--) {
    const { item, sourceItemId, sourceThreadId } = rows[index]!;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    if (item.type === "user_message" && item.inputIntent === "queued_turn") continue;
    const message = messageById.get(item.messageId) ?? item;
    let found = linksByMessage.get(message);
    if (found === undefined) linksByMessage.set(message, (found = linksIn(message.text)));
    for (let place = found.length - 1; place >= 0; place--) {
      const { url, label } = found[place]!;
      let key: string;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
        key = parsed.href;
      } catch {
        continue;
      }
      const newer = links.get(key);
      if (newer !== undefined) {
        // Written out once and only pasted later: the words still say what it is.
        if (newer.label === null && label !== null) links.set(key, { ...newer, label });
        continue;
      }
      links.set(key, {
        key,
        url,
        label,
        byUser: item.type === "user_message" && item.createdBy === "user",
        at: DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
        target: { sourceItemId, sourceThreadId, messageId: item.messageId },
      });
    }
  }
  return [...links.values()];
}

/** The links whose words or address contain every word typed. */
export function filterThreadWebLinks(
  links: ReadonlyArray<ThreadWebLink>,
  query: string,
): ReadonlyArray<ThreadWebLink> {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return links;
  return links.filter((link) => {
    const text = `${link.label ?? ""} ${link.url}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
