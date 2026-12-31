import { expect, it } from "@effect/vitest";
import {
  type ApiKeyConnection,
  type SecretRequestAnswerInput,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  connectDetails,
  keyNameLabel,
  proposalChatNote,
  proposalLine,
  shownCommand,
} from "./connectRequest.ts";
import {
  apiKeyConnectionLabel,
  apiKeyRecipient,
  keyOfOneComputer,
  savedKeyOffers,
  secretRequestAnswerInput,
  secretRequestApproval,
  secretRequestDisplay,
  type SecretRequestItem,
} from "./secretRequest.ts";

const program: ApiKeyConnection = {
  device: "Remote",
  kind: "command",
  tool: "run_probe.py",
  variable: "PARALLEL_API_KEY",
  target: "/work/.venv/bin/python",
  resolved: "/usr/bin/python3.13",
  argsDigest: "0".repeat(64),
  delivery: "env",
};
const card = (connection = program, args: readonly string[] = ["/work/run_probe.py", "a b"]) => ({
  id: TurnItemId.make("card"),
  threadId: ThreadId.make("chat"),
  label: "Let run_probe.py use your Parallel key?",
  reason: "python run_probe.py with 1 more argument, on Remote",
  apiKey: { name: "PARALLEL_API_KEY", connect: { keyId: "key", connection, args, until: 1_000 } },
});

it("shows a program the owner is asked to allow, whole behind Details", () => {
  expect(secretRequestApproval(card(), "chat")).toEqual({
    heading: "Let run_probe.py use your Parallel key?",
    summary: "python run_probe.py with 1 more argument, on Remote",
    rows: [
      {
        id: "gets",
        label: "Gets the key",
        detail:
          "/work/.venv/bin/python, a link to /usr/bin/python3.13, runs as you on Remote and gets PARALLEL_API_KEY in its environment.",
      },
      {
        id: "command",
        label: "Command",
        detail: "/work/.venv/bin/python /work/run_probe.py 'a b'",
        code: true,
      },
    ],
    repo: undefined,
    paths: [],
    notice:
      "It gets the key each time it runs, from any chat, until you disconnect it in Settings. Only allow programs you trust.",
    confirm: "Allow",
    decline: "Not now",
    folded: true,
  });
  expect(proposalLine({ connection: program, args: ["/work/run_probe.py"] })).toBe(
    "run_probe.py on Remote wants this key",
  );
});

it("keeps catalogue names and addresses public without treating their prefixes as public", () => {
  const settingsRow = (name: string, target: string) => {
    const connection = { ...program, kind: "api" as const, tool: "api", variable: name, target };
    const recipient = apiKeyRecipient(connection, name, false, keyNameLabel(true, name), true);
    return JSON.stringify(connectDetails({ connection, args: [] }, name, recipient, true));
  };
  const known = settingsRow("OPENAI_API_KEY", "https://api.openai.com/v1");
  expect(known).toContain("OPENAI_API_KEY");
  expect(known).toContain("https://api.openai.com/v1");
  expect(settingsRow("ZUQ_OPENAI_API_KEY", "https://api.openai.com.zuq.invalid")).not.toMatch(
    /zuq/i,
  );
  expect(settingsRow("OPENAI_API_KEY", "https://api.openai.com/zuq")).not.toMatch(/zuq/i);
});

it("says when Allow also lets commands of the chat get the key, and tells the server so", () => {
  const asked = card();
  const forChat = { ...asked.apiKey!.connect!, forChat: true as const };
  const marked = { ...asked, apiKey: { ...asked.apiKey!, connect: forChat } };
  const { notice, confirm, decline } = secretRequestApproval(marked, "chat")!;
  expect(notice).toBe(
    "It gets the key each time it runs, from any chat, until you disconnect it in Settings. Commands in this chat can also get the key itself, until you revoke that in Settings. Only allow programs you trust.",
  );
  // No new switch and no second button.
  expect([confirm, decline]).toEqual(["Allow", "Not now"]);
  // Only an app that showed the sentence says so with the answer.
  const allow = { type: "approve-project", scope: "chat" } as const;
  expect(secretRequestAnswerInput(marked, allow)?.answer).toEqual({
    type: "connect",
    itself: true,
  });
  expect(secretRequestAnswerInput(asked, allow)?.answer).toEqual({ type: "connect" });
  // Settings answers for the chat that asks.
  expect(proposalChatNote(forChat)).toBe(
    " Commands in the chat that asks can also get the key itself.",
  );
  expect(proposalChatNote({})).toBe("");
});

it("names the script only when what runs it is an interpreter, also behind a link", () => {
  const args = ["/work/run_probe.py"];
  // A link called python that leads to another program: that program gets the key.
  const elsewhere = { ...program, target: "/work/bin/python", resolved: "/usr/bin/env" };
  expect(proposalLine({ connection: elsewhere, args })).toBe("python on Remote wants this key");
  expect(
    proposalLine({ connection: { ...program, resolved: "/opt/uv/bin/python3.13" }, args }),
  ).toBe("run_probe.py on Remote wants this key");
  const { resolved: _, ...typed } = program;
  expect(proposalLine({ connection: typed, args })).toBe("run_probe.py on Remote wants this key");
});

it("says before the fold when a key goes somewhere its provider isn't known for", () => {
  const { resolved: _, argsDigest: __, ...rest } = program;
  const proxy: ApiKeyConnection = {
    ...rest,
    kind: "api",
    tool: "api",
    variable: "API_KEY",
    target: "https://proxy.example.invalid/v1",
    providerProxy: true,
  };
  const asked = card(proxy, []);
  const info = secretRequestApproval(
    { ...asked, apiKey: { ...asked.apiKey, name: "OPENAI_API_KEY" } },
    "chat",
  );
  expect(info?.notice).toBe(
    "Requests from Remote send OPENAI_API_KEY to https://proxy.example.invalid instead of the default https://api.openai.com. Only allow addresses you trust.",
  );
  expect(proposalLine(asked.apiKey.connect)).toBe(
    "A chat on Remote wants to send this key to proxy.example.invalid",
  );
  expect(info?.rows.map((row) => row.detail)).toContain("https://proxy.example.invalid/v1");
});

it("leaves nothing in a command or an option invisible", () => {
  expect(shownCommand(["/bin/tool", "it's", "a\u202eb", "x\ny", "no\u00a0break", ""])).toBe(
    "/bin/tool 'it'\\''s' $'a\\u{202e}b' $'x\\ny' $'no\\u{a0}break' ''",
  );
  const rows = connectDetails(
    {
      connection: { ...program, kind: "mcp", baseVariable: "API_BASE", fileTemplate: "k={{KEY}}" },
      args: [],
      publicOptions: [
        { name: "HOST", value: "a\u200bb" },
        { name: "MODE", value: "" },
      ],
    },
    "SEARCH_KEY",
    "Tool gets it.",
  );
  expect(rows.slice(2).map(({ label, detail }) => [label, detail])).toEqual([
    ["Variable", "PARALLEL_API_KEY"],
    ["Address variable", "API_BASE"],
    ["HOST", "a\\u{200b}b"],
    ["MODE", "(empty)"],
    ["Config file", "k={{KEY}}"],
  ]);
});

it("is answered with one tap, never with a value, and says how it ended", () => {
  const item = card();
  const answers: ReadonlyArray<
    [Parameters<typeof secretRequestAnswerInput>[1], SecretRequestAnswerInput["answer"] | null]
  > = [
    [{ type: "approve-project", scope: "chat" }, { type: "connect" }],
    [{ type: "decline" }, { type: "decline" }],
    [{ type: "save", values: ["pasted"] }, null],
    [{ type: "use-saved", keyId: "key" }, null],
  ];
  for (const [answer, sent] of answers)
    expect(secretRequestAnswerInput(item, answer)?.answer ?? null).toEqual(sent);
  expect(
    savedKeyOffers(
      item,
      [
        {
          id: "key",
          name: "PARALLEL_API_KEY",
          label: "Parallel",
          scope: "all",
          threadId: null,
          createdAt: 0,
          expiresAt: null,
        },
      ],
      0,
    ),
  ).toEqual([]);

  const ended = (secretStatus: SecretRequestItem["secretStatus"], at: number) => {
    const shown = secretRequestDisplay(
      { ...item, secretStatus, completedAt: DateTime.makeUnsafe(at) },
      "local",
    );
    return "label" in shown ? shown.label : shown.kind;
  };
  expect([
    ended("pending", 0),
    ended("saved", 5),
    ended("declined", 5),
    ended("cancelled", 5),
    ended("cancelled", 1_000),
  ]).toEqual(["pending", "Allowed", "Not now", "Request ended", "No answer for a day"]);
});

it("names no computer on a card from a computer that has no second one", () => {
  const here: ApiKeyConnection = { ...program, device: "Mac" };
  const asked = card(here);
  const alone = { ...asked, reason: "python run_probe.py with 1 more argument" };
  const info = secretRequestApproval(
    { ...alone, apiKey: { ...alone.apiKey, alone: true } },
    "chat",
  );
  expect(info?.rows[0]?.detail).toBe(
    "/work/.venv/bin/python, a link to /usr/bin/python3.13, runs as you and gets PARALLEL_API_KEY in its environment.",
  );
  expect(proposalLine({ connection: here, args: ["/work/run_probe.py"] }, true)).toBe(
    "run_probe.py wants this key",
  );
  const { resolved: _, argsDigest: __, ...rest } = here;
  const address: ApiKeyConnection = {
    ...rest,
    kind: "api",
    tool: "api",
    variable: "API_KEY",
    target: "https://proxy.example.invalid/v1",
    providerProxy: true,
  };
  const route = card(address, []);
  expect(
    secretRequestApproval(
      { ...route, apiKey: { ...route.apiKey, name: "OPENAI_API_KEY", alone: true } },
      "chat",
    )?.notice,
  ).toBe(
    "Requests with OPENAI_API_KEY go to https://proxy.example.invalid instead of the default https://api.openai.com. Only allow addresses you trust.",
  );
  expect(proposalLine(route.apiKey.connect, true)).toBe(
    "A chat wants to send this key to proxy.example.invalid",
  );
  expect(apiKeyConnectionLabel(here, true)).toBe(
    "run_probe.py · PARALLEL_API_KEY · environment · /work/.venv/bin/python",
  );
  expect(apiKeyConnectionLabel(address, true)).toBe(
    "Provider proxy · https://proxy.example.invalid/v1",
  );
  for (const said of [JSON.stringify(info), apiKeyRecipient(here, "PARALLEL_API_KEY", true)])
    expect(said).not.toMatch(/\bMac\b|Remote/);
  expect(keyOfOneComputer({ alone: true })).toBe(true);
  expect(keyOfOneComputer({})).toBe(false);
});
