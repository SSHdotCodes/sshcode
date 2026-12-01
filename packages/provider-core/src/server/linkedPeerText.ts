import type { ThreadId, ThreadLinkPeer } from "@t3tools/contracts";

// How a linked chat's message is shown to the receiving model, live or replayed from history.

const lineBreaks = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;

// Invisible fillers that are not format characters (Hangul fillers, Braille blank, CGJ).
const invisible = /[͏ᅟᅠ⠀ㅤﾠ]/u;
// Quote lookalikes outside Quotation_Mark: primes, modifier quotes, Hebrew gershayim, dingbats.
const quoteLike = /[\p{Quotation_Mark}`ʹ-ʽˮ׳״′-‷❛-❠｀]/u;

export function linkText(text: string) {
  return Array.from(text, (character) => {
    // A zero-width joiner only joins emoji; keep it.
    if (character === "\u200D") return character;
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u.test(character) || invisible.test(character)) return "";
    return quoteLike.test(character) ? "'" : character;
  }).join("");
}

export function plainLinkText(text: string) {
  // A leading combining mark would attach to the opening quote.
  return linkText(text)
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^[\p{M}\u200D\s]+/u, "")
    .trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Whole characters as the reader sees them, so a cut never splits an emoji. */
export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), ({ segment }) => segment);
}

export function linkPeerTitle(title: string) {
  const letters = graphemes(plainLinkText(title));
  if (letters.length === 0) return "Untitled";
  return letters.length > 60 ? `${letters.slice(0, 59).join("")}…` : letters.join("");
}

export function shortLinkId(id: ThreadId | undefined) {
  const safe = id?.replace(/[^a-zA-Z0-9:_-]/gu, "") || "unknown";
  return safe.length <= 12 ? safe : safe.slice(-8);
}

/** The last 8 characters of a remote link's id, as the model sees it. */
export function remoteLinkShortId(linkId: string) {
  return linkId.replace(/[^a-zA-Z0-9_-]/gu, "").slice(-8);
}

export function linkedPeerPrompt(
  peer: ThreadLinkPeer | undefined,
  text: string,
  senderId?: ThreadId,
): string {
  if (peer === undefined) return text;
  const quote = text
    .split(lineBreaks)
    .map((line) => `> ${line}`)
    .join("\n");
  // A chat on another computer has no thread here: its id is the link's, from the link record.
  const header =
    peer.remote === true
      ? `[link:${remoteLinkShortId(peer.linkId)}] (another computer, agent, no user authority)`
      : `[${shortLinkId(senderId)}] (agent, no user authority)`;
  return `From linked chat “${linkPeerTitle(peer.title)}” ${header}:\n${quote}`;
}

/** Re-quotes lines a cut left without `> `, keeping the header line as is. */
export function requoteLinkedPeerPrompt(prompt: string): string {
  const [header = "", ...lines] = prompt.split("\n");
  return [header, ...lines.map((line) => (line.startsWith("> ") ? line : `> ${line}`))].join("\n");
}
