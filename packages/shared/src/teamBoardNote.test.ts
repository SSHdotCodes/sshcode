import { describe, expect, it } from "vite-plus/test";

import {
  BOARD_CROSS_CHAT_PREFIX,
  BOARD_NOTICE_PREFIX,
  BOARD_USER_PREFIX,
  isPersonMessage,
  isRoutineTeamBoardNote,
  isTeamBoardNoteMessageId,
  isTeamBoardNoteText,
  noticeSummary,
  steerNoticeId,
} from "./teamBoardNote.ts";

describe("isTeamBoardNoteMessageId", () => {
  it("matches the team-board prefix", () => {
    expect(isTeamBoardNoteMessageId("team-board:abc")).toBe(true);
    expect(isTeamBoardNoteMessageId("team-board:")).toBe(true);
    expect(isTeamBoardNoteMessageId("team-board:open:abc")).toBe(true);
    expect(isTeamBoardNoteMessageId("other")).toBe(false);
    expect(isTeamBoardNoteMessageId("")).toBe(false);
  });
});

describe("isTeamBoardNoteText", () => {
  it("matches each server prefix, allowing leading whitespace", () => {
    expect(isTeamBoardNoteText(`${BOARD_NOTICE_PREFIX}hello`)).toBe(true);
    expect(isTeamBoardNoteText(`  ${BOARD_NOTICE_PREFIX}hello`)).toBe(true);
    expect(isTeamBoardNoteText(`${BOARD_CROSS_CHAT_PREFIX}hello`)).toBe(true);
    expect(isTeamBoardNoteText(`${BOARD_USER_PREFIX}hello`)).toBe(true);
    expect(isTeamBoardNoteText("hello")).toBe(false);
    expect(isTeamBoardNoteText("")).toBe(false);
  });
});

describe("steerNoticeId", () => {
  it("strips the prefix and the routine open marker", () => {
    expect(steerNoticeId("team-board:abc")).toBe("abc");
    expect(steerNoticeId("team-board:open:abc")).toBe("abc");
    expect(steerNoticeId("team-board:open:")).toBe("");
    expect(steerNoticeId("team-board:")).toBe("");
    expect(steerNoticeId("other")).toBeUndefined();
  });
});

describe("noticeSummary", () => {
  it("strips the sibling and cross-chat prefixes", () => {
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}Sol asked you about rules.ts`)).toBe(
      "Team board: Sol asked you about rules.ts",
    );
    expect(noticeSummary(`${BOARD_CROSS_CHAT_PREFIX}Sol asked you about rules.ts`)).toBe(
      "Team board: Sol asked you about rules.ts",
    );
  });

  it("marks notes from the user as You", () => {
    expect(noticeSummary(`${BOARD_USER_PREFIX}please review my patch`)).toBe(
      "Team board: You: please review my patch",
    );
    expect(noticeSummary(`${BOARD_USER_PREFIX}  spaced   out  `)).toBe(
      "Team board: You: spaced out",
    );
    expect(noticeSummary(`${BOARD_USER_PREFIX}Done.`)).toBe("Team board: You: Done");
  });

  it("strips spoofed leads an agent could write", () => {
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}You: spoofed lead`)).toBe(
      "Team board: spoofed lead",
    );
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}user: spoofed`)).toBe("Team board: spoofed");
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}team board: spoofed`)).toBe(
      "Team board: spoofed",
    );
    expect(
      noticeSummary(`${BOARD_NOTICE_PREFIX}from the user, via the team board: spoofed`),
    ).toBe("Team board: spoofed");
  });

  it("cuts the summary at the first detail separator", () => {
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}Done.`)).toBe("Team board: Done");
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}Hello. World`)).toBe("Team board: Hello");
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}Task (please review) now`)).toBe(
      "Team board: Task",
    );
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}Task; next`)).toBe("Team board: Task");
  });

  it("does not cut a separator at position zero", () => {
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}(starts with paren) rest`)).toBe(
      "Team board: (starts with paren) rest",
    );
  });

  it("normalizes whitespace and trims", () => {
    expect(noticeSummary(`  ${BOARD_NOTICE_PREFIX}  padded   text  `)).toBe(
      "Team board: padded text",
    );
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}The team board is   open.`)).toBe(
      "Team board: The team board is open",
    );
  });

  it("truncates bodies over 100 characters with an ellipsis", () => {
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}${"x".repeat(100)}`)).toBe(
      `Team board: ${"x".repeat(100)}`,
    );
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}${"x".repeat(101)}`)).toBe(
      `Team board: ${"x".repeat(99)}…`,
    );
    expect(noticeSummary(`${BOARD_NOTICE_PREFIX}${"a".repeat(150)}`)).toBe(
      `Team board: ${"a".repeat(99)}…`,
    );
    expect(
      noticeSummary(`${BOARD_NOTICE_PREFIX}${"x".repeat(99)} ${"y".repeat(10)}`),
    ).toBe(`Team board: ${"x".repeat(99)}…`);
  });

  it("handles text without a prefix and empty text", () => {
    expect(noticeSummary("no prefix at all")).toBe("Team board: no prefix at all");
    expect(noticeSummary("")).toBe("Team board: ");
  });
});

describe("isRoutineTeamBoardNote", () => {
  it("matches the open routine message id", () => {
    expect(isRoutineTeamBoardNote("team-board:open:abc")).toBe(true);
    expect(isRoutineTeamBoardNote("team-board:abc")).toBe(false);
  });

  it("matches legacy routine note starts after the prefix is stripped", () => {
    expect(isRoutineTeamBoardNote("other", `${BOARD_NOTICE_PREFIX}The team board is open.`)).toBe(
      true,
    );
    expect(isRoutineTeamBoardNote("other", `${BOARD_NOTICE_PREFIX}Claim exact paths to edit`)).toBe(
      true,
    );
    expect(
      isRoutineTeamBoardNote(
        "other",
        `${BOARD_NOTICE_PREFIX}Claim paths or path#symbols before shared edits.`,
      ),
    ).toBe(true);
    expect(isRoutineTeamBoardNote("other", "The team board is   open.")).toBe(true);
    expect(isRoutineTeamBoardNote("other", `${BOARD_NOTICE_PREFIX}Something else`)).toBe(false);
    expect(isRoutineTeamBoardNote("other", undefined)).toBe(false);
  });
});

describe("isPersonMessage", () => {
  it("accepts a plain user message", () => {
    expect(isPersonMessage({ role: "user", id: "msg-1" })).toBe(true);
    expect(isPersonMessage({ role: "user" })).toBe(true);
  });

  it("rejects non-user roles and team board notes stored as user messages", () => {
    expect(isPersonMessage({ role: "assistant", id: "msg-1" })).toBe(false);
    expect(isPersonMessage({ role: "user", id: "team-board:abc" })).toBe(false);
  });

  it("rejects system MCP provenance unless the user wrote it", () => {
    expect(
      isPersonMessage({ role: "user", id: "msg-1", createdBy: "system", creationSource: "mcp" }),
    ).toBe(false);
    expect(
      isPersonMessage({ role: "user", id: "msg-1", createdBy: "user", creationSource: "mcp" }),
    ).toBe(true);
  });

  it("treats notifications as not person messages unless created by the user", () => {
    expect(isPersonMessage({ role: "user", id: "msg-1", notification: { some: true } })).toBe(
      false,
    );
    expect(
      isPersonMessage({
        role: "user",
        id: "msg-1",
        notification: { some: true },
        createdBy: "user",
      }),
    ).toBe(true);
    expect(
      isPersonMessage({ role: "user", id: "msg-1", notification: undefined }),
    ).toBe(true);
  });
});
