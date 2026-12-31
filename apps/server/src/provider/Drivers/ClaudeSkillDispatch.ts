/**
 * ClaudeSkillDispatch — turns `$skill` mentions in a composer prompt into the
 * slash invocation Claude Code actually runs.
 *
 * The composer inserts `$name` for every provider. Codex parses that natively;
 * Claude Code does not, and treats it as prose. Claude Code's only user-side
 * invocation is a text block whose first character is `/`: the harness
 * expands `/name args` into the SKILL.md body, and every character after the
 * name (newlines included) arrives as `ARGUMENTS`. Verified against the CLI in
 * stream-json mode, which is what the Agent SDK uses:
 *
 *  - The check runs on the LAST text block of the message. Earlier text
 *    blocks are preserved verbatim, and image blocks may sit before it.
 *  - Leading whitespace, or a `/name` that starts a later line of the same
 *    block, is literal text.
 *  - Only one skill expands per message; a second `/x` becomes argument text
 *    (anthropics/claude-code#87113). The model still starts the rest through
 *    its Skill tool when it reads `/name` in the prompt, so earlier mentions
 *    are rewritten to `/name` inline.
 *
 * So one mention anywhere in the prompt becomes a guaranteed invocation, and
 * the user's text on either side is kept in order.
 *
 * @module provider/Drivers/ClaudeSkillDispatch
 */

import { attachedDataRanges } from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

export interface ClaudeSkillDispatch {
  /** Text before the dispatched mention, or `undefined` when it opens the prompt. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
  readonly skillName: string;
}

/**
 * Split `prompt` around the last `$skill` mention that names a known skill.
 * Returns `undefined` when there is nothing to dispatch, in which case the
 * prompt should go out unchanged. Mentions that do not match a discovered
 * skill stay literal: a `$HOME` in prose must not become a command.
 *
 * `request` is the part that asks for something now. What stands around it (the
 * history of a chat that changed models, a subagent's report, attached files) and
 * the data attached to it can name a skill without asking for it to run.
 */
export function planClaudeSkillDispatch(
  prompt: string,
  skillNames: ReadonlySet<string>,
  request: { readonly start: number; readonly end: number } = { start: 0, end: prompt.length },
): ClaudeSkillDispatch | undefined {
  const named = [...prompt.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
    const name = match[2] ?? "";
    const start = match.index + (match[1]?.length ?? 0);
    const end = match.index + match[0].length;
    if (!skillNames.has(name) || start < request.start || end > request.end) return [];
    return [{ name, start, end }];
  });
  const attached = named.length === 0 ? [] : attachedDataRanges(prompt);
  const mentions = named.filter(
    ({ start }) => !attached.some((range) => start >= range.start && start < range.end),
  );
  const last = mentions.at(-1);
  if (!last) {
    return undefined;
  }

  const leading = prompt.slice(0, last.start);
  const trailing = prompt.slice(last.end);
  const leadingWithInlineSlashes = mentions
    .slice(0, -1)
    .reduceRight(
      (text, mention) =>
        `${text.slice(0, mention.start)}/${mention.name}${text.slice(mention.end)}`,
      leading,
    )
    .trimEnd();

  // Claude only attaches @files from the last block. Keep the original prose in place
  // and repeat just the missing references after the skill's own arguments.
  const files = new Set<string>();
  const filePattern = /(?<!\S)@(?:"[^"\r\n]+"|[^\s"]+)/gu;
  for (const match of leading.slice(request.start).matchAll(filePattern)) {
    const start = request.start + match.index;
    if (!attached.some((range) => start >= range.start && start < range.end)) files.add(match[0]);
  }
  if (files.size > 0) {
    for (const match of trailing.matchAll(filePattern)) files.delete(match[0]);
  }
  const fileLine = files.size > 0 ? `\n${[...files].join(" ")}` : "";

  // Claude Code takes everything up to the first space for the name, a comma too.
  const separator = trailing.length > 0 && !/^\s/.test(trailing) ? " " : "";
  return {
    leadingText: leadingWithInlineSlashes.length > 0 ? leadingWithInlineSlashes : undefined,
    commandText: `/${last.name}${separator}${trailing}`.trimEnd() + fileLine,
    skillName: last.name,
  };
}
