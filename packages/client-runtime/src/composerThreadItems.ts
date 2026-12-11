import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { threadSearchMatchKey, type EnvironmentThreadSearchMatch } from "./state/threadSearch.ts";

const COMPOSER_THREAD_RESULT_LIMIT = 5;

export interface ComposerThreadCandidate {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null;
  /** What the chat runs on; a description may name it ("the Muse Wonder one"). */
  readonly providerInstanceId?: string | undefined;
  readonly modelSelection?: { readonly model: string } | null | undefined;
  /** Says whether an agent started the chat as its subagent. */
  readonly lineage?: { readonly relationshipToParent: string | null } | undefined;
}

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
}

/**
 * Threads the `@` picker offers next to file paths. The agent can only read threads on its
 * own server, so candidates stay within the composer's environment unless the caller names
 * other machines: a chat picked from one of those travels as its transcript instead. A query
 * is required: bare `@` stays a file picker. Overview opts into empty queries and
 * working-first ordering.
 */
export function matchComposerThreadItems(input: {
  shells: ReadonlyArray<ComposerThreadCandidate>;
  environmentId: EnvironmentId;
  excludeThreadId: ThreadId | null;
  query: string;
  allowEmptyQuery?: boolean;
  workingThreadIds?: ReadonlySet<ThreadId>;
  limit?: number;
  /** Another machine's name when its chats may be offered too; null leaves them out. */
  otherEnvironmentLabel?: (environmentId: EnvironmentId) => string | null;
}): ComposerThreadItem[] {
  const otherLabels = new Map<EnvironmentId, string | null>();
  const otherLabel = (environmentId: EnvironmentId) => {
    if (environmentId === input.environmentId || !input.otherEnvironmentLabel) return null;
    if (!otherLabels.has(environmentId))
      otherLabels.set(environmentId, input.otherEnvironmentLabel(environmentId));
    return otherLabels.get(environmentId) ?? null;
  };
  const query = input.query.trim().toLowerCase();
  if (query.length === 0 && !input.allowEmptyQuery) return [];
  return input.shells
    .filter(
      (shell) =>
        (shell.environmentId === input.environmentId || otherLabel(shell.environmentId) !== null) &&
        shell.id !== input.excludeThreadId &&
        shell.archivedAt === null &&
        shell.deletedAt == null &&
        shell.title.toLowerCase().includes(query),
    )
    .sort(
      (left, right) =>
        Number(input.workingThreadIds?.has(right.id) ?? false) -
          Number(input.workingThreadIds?.has(left.id) ?? false) ||
        right.updatedAt.localeCompare(left.updatedAt),
    )
    .slice(0, input.limit ?? COMPOSER_THREAD_RESULT_LIMIT)
    .map((shell) => ({
      id: `thread:${shell.environmentId}:${shell.id}`,
      type: "thread",
      thread: { environmentId: shell.environmentId, threadId: shell.id },
      label: shell.title,
      description:
        shell.environmentId !== input.environmentId
          ? `Chat on ${otherLabel(shell.environmentId)}`
          : input.workingThreadIds?.has(shell.id)
            ? "Working chat"
            : "Thread",
    }));
}

const CHAT_MENTION_RESULT_LIMIT = 8;
// The search did not return the chat.
const UNRANKED = Number.MAX_SAFE_INTEGER;
const CHAT_MENTION_QUERY_MAX_LENGTH = 200;

// Words that only say "a chat" or hold a description together. They name nothing to look
// for, and the keyword half of the server's search needs every word it is given.
const CHAT_MENTION_FILLER = new Set(
  (
    "a an and about at chat chats conversation conversations convo for from i in is it my of " +
    "on one our session sessions that the thread threads this to was we were where which with"
  ).split(" "),
);

// "student's" is the word "student": its ending is no word of its own.
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/['\u2019]s(?![\p{L}\p{N}])/gu, "")
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The words of a chat's description that can match something. A lone letter says nothing
 * (it matched every title with an "'s" in it); a lone digit can be a version ("Qwen 4").
 */
export function chatMentionWords(query: string): string[] {
  const seen = new Set<string>();
  return wordsOf(query).filter((word) => {
    if (CHAT_MENTION_FILLER.has(word) || seen.has(word)) return false;
    if (word.length === 1 && !/\p{N}/u.test(word)) return false;
    seen.add(word);
    return true;
  });
}

/**
 * What to ask the server's chat search for: the description without its filler words
 * ("chat with black hole muse wonder" asks for "black hole muse wonder"). A description made
 * of nothing else is asked as written.
 */
export function chatMentionSearchQuery(query: string): string {
  // Keep dotted identifiers such as example.dev together in message search.
  const words = [
    ...new Set(
      (query.match(/[\p{L}\p{N}]+(?:[.'’][\p{L}\p{N}]+)*/gu) ?? []).flatMap((part) =>
        part.includes(".") ? [part.toLowerCase()] : chatMentionWords(part),
      ),
    ),
  ];
  return (words.length > 0 ? words.join(" ") : query.trim()).slice(
    0,
    CHAT_MENTION_QUERY_MAX_LENGTH,
  );
}

// A described word matches a title word it begins ("simul" for "simulation") or that it
// only adds an ending to ("taxes" for "tax"). "opencode" is not "open".
const sameWord = (word: string, token: string) =>
  word === token ||
  (word.length >= 3 && token.startsWith(word)) ||
  (token.length >= 3 && word.startsWith(token) && word.length - token.length <= 2);

/** What a search can read a chat's name from: its title and what it runs on. */
export interface NameableChat {
  readonly title: string;
  readonly model?: string | null | undefined;
  readonly providerInstanceId?: string | null | undefined;
}

/**
 * How far a description's words name a chat. `named` counts in tenths so equal matches
 * compare equal: ten for a word the title carries, eight for one only its model or harness
 * carries. The model counts a little less than the title: many chats share one. It still has
 * to tell apart chats whose titles are the same, which is when it gets named.
 */
export function chatNaming(
  words: ReadonlyArray<string>,
  chat: NameableChat,
): { named: number; share: number; inTitle: number; covered: number } {
  const title = wordsOf(chat.title);
  const runsOn = wordsOf(`${chat.model ?? ""} ${chat.providerInstanceId ?? ""}`);
  let named = 0;
  let inTitle = 0;
  let covered = 0;
  for (const word of words) {
    if (title.some((token) => sameWord(word, token))) {
      named += 10;
      inTitle += 1;
      covered += 1;
    } else if (runsOn.some((token) => sameWord(word, token))) {
      named += 8;
      covered += 1;
    }
  }
  return { named, share: words.length > 0 ? named / (10 * words.length) : 0, inTitle, covered };
}

/** A chat as a list search reads it: its name, plus extra terms such as its pull request. */
export interface SearchableChat extends NameableChat {
  readonly extraTerms?: ReadonlyArray<string> | undefined;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * How well a chat list search names a chat, or null when it doesn't match. Higher is better:
 * the title is what was typed (6) or starts with it (5), has it as words together (4), has
 * every word in any order ("black simul" for "Build Black Hole Simulation", 3), gets the
 * rest from its model or harness (2), or only contains the typed letters (1, also a pull
 * request term). Each of 5, 4 and 3 gains a half when the words are whole ones. Filler
 * words ("the", "chat") don't have to match.
 */
export function chatTitleSearchScore(query: string, chat: SearchableChat): number | null {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (phrase.length === 0) return null;
  const title = chat.title.toLowerCase().replace(/\s+/g, " ");
  if (title === phrase) return 6;
  // Whole words beat a word that only starts with what was typed ("test" over "testing").
  const wholeWords = (pattern: string) =>
    new RegExp(`(?:^|[^\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "u").test(title);
  const escaped = escapeRegExp(phrase);
  if (title.startsWith(phrase)) return wholeWords(escaped) ? 5.5 : 5;
  if (new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}`, "u").test(title)) {
    return wholeWords(escaped) ? 4.5 : 4;
  }
  const words = chatMentionWords(query);
  if (words.length > 0) {
    const naming = chatNaming(words, chat);
    if (naming.inTitle === words.length) {
      const titleWords = new Set(wordsOf(chat.title));
      return words.every((word) => titleWords.has(word)) ? 3.5 : 3;
    }
    if (naming.inTitle > 0 && naming.covered === words.length) return 2;
  }
  if (title.includes(phrase)) return 1;
  return chat.extraTerms?.some((term) => term.toLowerCase().includes(phrase)) ? 1 : null;
}

/**
 * The chats a list search names, best first (`chatTitleSearchScore`). Equal matches keep the
 * order `items` came in (a list's usual order: pinned as arranged, working, then history),
 * or with `activityMsOf`, the most recently active first. Lists used to keep their usual
 * order outright, which buried the chat a search named under weaker matches.
 */
export function rankChatsByTitleSearch<T>(
  items: ReadonlyArray<T>,
  query: string,
  chatOf: (item: T) => SearchableChat,
  activityMsOf?: (item: T) => number,
): T[] {
  const activity = (item: T) => {
    const ms = activityMsOf?.(item) ?? 0;
    return Number.isFinite(ms) ? ms : 0;
  };
  return items
    .flatMap((item, index) => {
      const score = chatTitleSearchScore(query, chatOf(item));
      return score === null ? [] : [{ item, index, score, activityMs: activity(item) }];
    })
    .sort(
      (left, right) =>
        right.score - left.score || right.activityMs - left.activityMs || left.index - right.index,
    )
    .map(({ item }) => item);
}

const NAMED_CHATS_ADDED_LIMIT = 20;

/**
 * Puts the chats a search names ahead of the ones that only talk about its words.
 * `results` is the list as found (title matches, then what was said in each chat), which
 * cannot see what a chat ran on: "muse wonder full black hole" found the two Muse Wonder
 * Full black hole chats eleventh and sixteenth, behind chats that mention those words.
 *
 * A chat is named when its title and model carry at least half the words, one of them in
 * the title; its model alone names it only when it carries every word ("muse wonder full").
 * More words named come first, and the found order settles the rest. `others` are chats no
 * search returned, in list order: those the title helps name are added.
 */
export function liftNamedChats<T>(input: {
  readonly query: string;
  readonly results: ReadonlyArray<T>;
  readonly chatOf: (result: T) => NameableChat | null;
  readonly others?: ReadonlyArray<T> | undefined;
}): T[] {
  const words = chatMentionWords(input.query);
  if (words.length === 0) return [...input.results];
  const naming = (result: T) => {
    const chat = input.chatOf(result);
    return chat ? chatNaming(words, chat) : null;
  };
  const ranked = input.results.map((result, index) => {
    const name = naming(result);
    const isNamed =
      name !== null && name.share >= 0.5 && (name.inTitle > 0 || name.covered === words.length);
    return { result, index, named: isNamed ? name.named : 0 };
  });
  let added = 0;
  for (const other of input.others ?? []) {
    if (added >= NAMED_CHATS_ADDED_LIMIT) break;
    const name = naming(other);
    if (name === null || name.share < 0.5 || name.inTitle === 0) continue;
    ranked.push({ result: other, index: ranked.length, named: name.named });
    added += 1;
  }
  return ranked
    .sort((left, right) => right.named - left.named || left.index - right.index)
    .map((entry) => entry.result);
}

/** Combines immediate title matches with indexed messages, including chats outside the loaded lists. */
export function rankComposerChatMentions(input: {
  shells: ReadonlyArray<ComposerThreadCandidate>;
  environmentId: EnvironmentId;
  excludeThreadId: ThreadId | null;
  query: string;
  matches: ReadonlyArray<
    Pick<
      EnvironmentThreadSearchMatch,
      | "environmentId"
      | "threadId"
      | "title"
      | "literal"
      | "matchStrength"
      | "activityAt"
      | "messageCreatedAt"
    >
  >;
  otherEnvironmentLabel?: (environmentId: EnvironmentId) => string | null;
  workingThreadIds?: ReadonlySet<ThreadId>;
  limit?: number;
  /** How long ago a chat was last used, as the app writes it ("2h ago"). */
  age?: (updatedAt: string) => string | null | undefined;
}): ComposerThreadItem[] {
  const words = chatMentionWords(input.query);
  const hasQuery = input.query.trim().length > 0;
  const keyOf = (shell: ComposerThreadCandidate) =>
    threadSearchMatchKey({ environmentId: shell.environmentId, threadId: shell.id });
  const matchesByKey = new Map(
    input.matches.map((match, rank) => [threadSearchMatchKey(match), { match, rank }]),
  );
  const candidates = new Map(input.shells.map((shell) => [keyOf(shell), shell]));
  for (const [key, { match }] of matchesByKey) {
    if (match.title === undefined || candidates.has(key)) continue;
    candidates.set(key, {
      id: match.threadId,
      environmentId: match.environmentId,
      title: match.title,
      updatedAt: match.activityAt ?? match.messageCreatedAt ?? "",
      archivedAt: null,
    });
  }
  const working = (shell: ComposerThreadCandidate) =>
    Number(input.workingThreadIds?.has(shell.id) ?? false);
  const ranked = [...candidates.values()]
    .flatMap((shell) => {
      const local = shell.environmentId === input.environmentId;
      const machine = local ? null : (input.otherEnvironmentLabel?.(shell.environmentId) ?? null);
      if (
        (local ? shell.id === input.excludeThreadId : machine === null) ||
        (!hasQuery && shell.archivedAt !== null) ||
        shell.deletedAt != null ||
        shell.lineage?.relationshipToParent === "subagent"
      )
        return [];
      const { named, inTitle, covered } = chatNaming(words, {
        title: shell.title,
        model: shell.modelSelection?.model,
        providerInstanceId: shell.providerInstanceId,
      });
      const indexed = matchesByKey.get(keyOf(shell));
      const keyword = (indexed?.match.matchStrength ?? 0) > 0;
      const literal = indexed?.match.literal ?? keyword;
      const completeName = words.length > 0 && covered === words.length;
      if (hasQuery && !completeName && !indexed) return [];
      return [
        {
          shell,
          machine,
          named: completeName ? named : 0,
          rank: indexed?.rank ?? UNRANKED,
          tier:
            literal || (completeName && inTitle === words.length)
              ? 2
              : completeName || keyword
                ? 1
                : 0,
        },
      ];
    })
    .sort(
      (left, right) =>
        right.tier - left.tier ||
        right.named - left.named ||
        left.rank - right.rank ||
        working(right.shell) - working(left.shell) ||
        right.shell.updatedAt.localeCompare(left.shell.updatedAt),
    );
  return ranked.slice(0, input.limit ?? CHAT_MENTION_RESULT_LIMIT).map(({ shell, machine }) => {
    // Chats often share a title (the same task given to several models), so each row says
    // what it ran on and when: the two things a description picks between.
    const model = shell.modelSelection?.model
      .replace(/\([^)]*\)/g, "")
      .split("/")
      .pop()
      ?.trim();
    const description = [
      machine,
      working(shell) ? "Working" : null,
      model || null,
      (shell.updatedAt && input.age?.(shell.updatedAt)) || null,
    ]
      .filter((part) => part !== null)
      .join(" · ");
    return {
      id: `thread:${shell.environmentId}:${shell.id}`,
      type: "thread",
      thread: { environmentId: shell.environmentId, threadId: shell.id },
      label: shell.title,
      description: description || "Chat",
    };
  });
}
