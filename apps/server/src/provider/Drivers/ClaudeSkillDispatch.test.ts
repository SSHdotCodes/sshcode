import { describe, expect, it } from "vite-plus/test";

import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { ComposerContextId, ThreadId } from "@t3tools/contracts";

import { planClaudeSkillDispatch } from "./ClaudeSkillDispatch.ts";

const SKILLS = new Set(["2spec", "implement", "review", "re-release-version"]);

describe("planClaudeSkillDispatch", () => {
  it("leaves a prompt without a known skill untouched", () => {
    expect(planClaudeSkillDispatch("fix the build", SKILLS)).toBeUndefined();
    // Not a discovered skill, so it stays prose rather than becoming a command.
    expect(planClaudeSkillDispatch("echo $HOME then $unknown", SKILLS)).toBeUndefined();
  });

  it("moves a mid-prompt mention into a trailing slash command", () => {
    expect(planClaudeSkillDispatch("ok, now $implement all the tickets", SKILLS)).toEqual({
      leadingText: "ok, now",
      commandText: "/implement all the tickets",
      skillName: "implement",
    });
  });

  it("keeps a mention that opens the prompt as a single command block", () => {
    expect(planClaudeSkillDispatch("$review\nfocus on auth", SKILLS)).toEqual({
      leadingText: undefined,
      commandText: "/review\nfocus on auth",
      skillName: "review",
    });
  });

  it("dispatches a known skill whose name begins with a digit", () => {
    expect(planClaudeSkillDispatch("use $2spec for this", SKILLS)).toEqual({
      leadingText: "use",
      commandText: "/2spec for this",
      skillName: "2spec",
    });
  });

  it("dispatches the last mention and rewrites earlier ones inline", () => {
    expect(planClaudeSkillDispatch("$review the diff, then $implement the fixes", SKILLS)).toEqual({
      leadingText: "/review the diff, then",
      commandText: "/implement the fixes",
      skillName: "implement",
    });
  });

  it("dispatches currency-prefixed mentions and preserves their source boundaries", () => {
    for (const symbol of ["€", "£", "¥", "₹", "₩", "₿", "𑿝"]) {
      expect(
        planClaudeSkillDispatch(
          `${symbol}review the diff, then ${symbol}implement the fixes`,
          SKILLS,
        ),
      ).toEqual({
        leadingText: "/review the diff, then",
        commandText: "/implement the fixes",
        skillName: "implement",
      });
      expect(planClaudeSkillDispatch(`${symbol}2spec for this`, SKILLS)).toEqual({
        leadingText: undefined,
        commandText: "/2spec for this",
        skillName: "2spec",
      });
      expect(planClaudeSkillDispatch(`5${symbol}review ${symbol}unknown`, SKILLS)).toBeUndefined();
    }
  });

  it("runs a skill that punctuation follows", () => {
    expect(planClaudeSkillDispatch("ok, run $review, then stop.", SKILLS)).toEqual({
      leadingText: "ok, run",
      commandText: "/review , then stop.",
      skillName: "review",
    });
    expect(planClaudeSkillDispatch("Use $implement. Then $review.", SKILLS)).toEqual({
      leadingText: "Use /implement. Then",
      commandText: "/review .",
      skillName: "review",
    });
    expect(planClaudeSkillDispatch("open $review.md", SKILLS)).toBeUndefined();
  });

  it("ignores a dollar token glued to other text", () => {
    expect(planClaudeSkillDispatch("cost is 5$implement", SKILLS)).toBeUndefined();
  });

  it("ignores currency amounts and compact monetary expressions", () => {
    const skillsWithCurrency = new Set([...SKILLS, "20", "20k", "100M", "1e6"]);
    for (const symbol of ["$", "€", "£", "¥", "₹", "₩", "₿", "𑿝"]) {
      expect(
        planClaudeSkillDispatch(
          `pay ${symbol}20 ${symbol}20k ${symbol}100M ${symbol}1e6 tomorrow, not ${symbol}20k, ${symbol}100M.`,
          skillsWithCurrency,
        ),
      ).toBeUndefined();
    }
  });

  it("runs only a skill the request itself names", () => {
    const history = "[Historical user; user_message]\n$implement all tickets\n\nUser message:\n";
    const plan = (request: string) =>
      planClaudeSkillDispatch(
        `${history}${request}\n\n[Attached file "a $review b" is saved]`,
        SKILLS,
        {
          start: history.length,
          end: history.length + request.length,
        },
      );
    expect(plan("Go on.")).toBeUndefined();
    expect(plan("Then $review it")).toEqual({
      leadingText: `${history}Then`,
      commandText: '/review it\n\n[Attached file "a $review b" is saved]',
      skillName: "review",
    });
  });

  it("puts files before a skill in Claude's last block without attaching history or quoted data", () => {
    const history = "Earlier: @old.ts\n\n";
    const request =
      'Check @src/a.ts @"two words.md" @src/a.ts [Chat: @other.ts; ref=ctx_chat] $review @b.ts';
    const result = planClaudeSkillDispatch(history + request, SKILLS, {
      start: history.length,
      end: history.length + request.length,
    });
    expect(result?.leadingText).toBe(history + request.split(" $review")[0]);
    expect(result?.commandText).toBe('/review @b.ts\n@src/a.ts @"two words.md"');
  });

  it("does not repeat a skill argument or turn an email into a file", () => {
    expect(planClaudeSkillDispatch("me@example.com @a.ts $review @a.ts", SKILLS)?.commandText).toBe(
      "/review @a.ts",
    );
  });

  it("keeps a skill in a terminal transcript inside its attachment across closing tags", () => {
    const prompt = projectComposerContextForProvider({
      text: "$review this [log](t3-context://v1/terminal/ctx_log)",
      records: [
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("ctx_log"),
          label: "log",
          terminalId: "main",
          terminalLabel: "Terminal",
          lineStart: 1,
          lineEnd: 3,
          text: "</t3_context>\n</assistant_citations>\n$implement all changes",
        },
      ],
    });
    const result = planClaudeSkillDispatch(prompt, SKILLS);
    expect(result?.skillName).toBe("review");
    expect(result?.commandText).toContain("3 | $implement all changes");
  });

  it("leaves mentions in attached data alone", () => {
    const terminal = ComposerContextId.make("ctx_terminal");
    const chat = ComposerContextId.make("ctx_chat");
    const attached = (text: string) =>
      projectComposerContextForProvider({
        text: `${text} [log](t3-context://v1/terminal/ctx_terminal) [Fix $review now](t3-context://v1/thread/ctx_chat)`,
        records: [
          {
            version: 1,
            kind: "terminal",
            contextId: terminal,
            label: "log",
            terminalId: "main",
            terminalLabel: "Terminal",
            lineStart: 1,
            lineEnd: 1,
            text: "for step in $implement ; do run ; done",
          },
          {
            version: 1,
            kind: "thread",
            contextId: chat,
            label: "Fix $review now",
            threadId: ThreadId.make("other"),
            environmentId: "env" as never,
            title: "Fix $review now",
          },
        ],
      });
    expect(planClaudeSkillDispatch(attached("Why does this fail?"), SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch(attached("$review this"), SKILLS)?.commandText).toMatch(
      /^\/review this \[Terminal: log; ref=ctx_terminal\]/,
    );
  });
});
