import {
  ApiKeyError,
  SecretRequestError,
  ThreadId,
  TurnItemId,
  type ApiKeyMetadata,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  apiKeySaveError,
  apiKeySaveInput,
  apiKeySentTo,
  apiKeyCustomExpiry,
  API_KEY_EXPIRY_PRESETS,
  apiKeyExpiryFromDays,
  composerSecretInput,
  formatComposerSecretPlaceholder,
  savedKeyAction,
  savedKeyOffers,
  secretAnswerNoticeIds,
  secretRequestAnswerInput,
  secretRequestApproval,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestPrivacyNote,
  type SecretRequestItem,
} from "./secretRequest.ts";

it("validates private Settings input, keeping the value out of ordinary serialization", () => {
  const data = apiKeySaveInput(" TEST_API_KEY ", "fixture-for-settings", null);
  expect(data?.action).toBe("save");
  expect(data?.name).toBe("TEST_API_KEY");
  expect(JSON.stringify(data)).not.toContain("fixture-for-settings");
  expect(apiKeySaveInput("key with spaces", "other", null)).toBeUndefined();
  expect(apiKeySaveInput("EXAMPLE", "EXAMPLE", null)).toBeUndefined();
  expect(apiKeySaveInput("EXAMPLE", "  ", null)).toBeUndefined();
});
const item = {
  id: TurnItemId.make("turn-item:secret-request:1"),
  threadId: ThreadId.make("thread-1"),
};

describe("secretRequestDisplay", () => {
  it("shows the form only while pending and maps every answer to its outcome copy", () => {
    const display = (secretStatus: SecretRequestItem["secretStatus"]) =>
      secretRequestDisplay({ secretStatus }, "local");
    expect(display("pending")).toEqual({ kind: "pending" });
    expect(display("saved")).toEqual({
      kind: "answered",
      outcome: "saved",
      label: "Saved securely and kept private",
    });
    expect(display("declined")).toEqual({
      kind: "answered",
      outcome: "declined",
      label: "Declined",
    });
    expect(display("cancelled")).toEqual({
      kind: "answered",
      outcome: "ended",
      label: "Request ended",
    });
  });

  it("never offers the form for a request inherited from another thread", () => {
    expect(secretRequestDisplay({ secretStatus: "pending" }, "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for an answer in the original chat",
    });
    expect(secretRequestDisplay({ secretStatus: "saved" }, "inherited")).toMatchObject({
      outcome: "saved",
    });
  });
});

describe("secretRequestAnswerInput", () => {
  it("refuses a blank save and trims the value the server will store", () => {
    expect(secretRequestAnswerInput(item, { type: "save", values: ["   "] })).toBeNull();
    expect(secretRequestAnswerInput(item, { type: "save", values: [" whsec_1 "] })).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer: { type: "save", secret: "whsec_1" },
    });
    expect(secretRequestAnswerInput(item, { type: "decline" })).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer: { type: "decline" },
    });
  });
});

describe("a credential in parts", () => {
  const fields = [{ label: "Token ID", placeholder: "ak-…" }, { label: "Token secret" }];
  const inParts = { ...item, label: "Modal token", fields };

  it("draws one labelled input per part, and one named by the card otherwise", () => {
    expect(secretRequestInputs(inParts)).toEqual([
      { label: "Token ID", placeholder: "ak-…" },
      { label: "Token secret", placeholder: "Paste the secret" },
    ]);
    expect(secretRequestInputs({ label: "GitHub token", placeholder: "ghp_…" })).toEqual([
      { label: "GitHub token", placeholder: "ghp_…" },
    ]);
  });

  it("sends every part in order, and only once each has a value", () => {
    expect(
      secretRequestAnswerInput(inParts, { type: "save", values: [" ak-1 ", "as-2"] })?.answer,
    ).toEqual({ type: "save", secrets: ["ak-1", "as-2"] });
    expect(secretRequestAnswerInput(inParts, { type: "save", values: ["ak-1", " "] })).toBeNull();
    expect(secretRequestAnswerInput(inParts, { type: "save", values: ["ak-1"] })).toBeNull();
    // A card without parts keeps the shape every server understands.
    expect(secretRequestAnswerInput(item, { type: "save", values: ["ak-1", "as-2"] })).toBeNull();
  });

  it("says how many parts were saved on its one row", () => {
    expect(secretRequestDisplay({ secretStatus: "saved", fields }, "local")).toEqual({
      kind: "answered",
      outcome: "saved",
      label: "Both parts saved privately",
    });
    expect(secretRequestDisplay({ secretStatus: "declined", fields }, "local")).toMatchObject({
      label: "Declined",
    });
  });
});

describe("secretAnswerNoticeIds", () => {
  // As stored: the answer notice is a notification row whose id encodes its message id.
  const card = (id: string) => ({ item: { type: "secret_request", id } });
  const notice = (cardId: string) => ({
    item: {
      type: "notification",
      id: `turn-item:message:${encodeURIComponent(`message:secret-request-answer:${cardId}`)}`,
    },
  });
  const cardId = "turn-item:secret-request:thread%3A1:modal";

  it("hides the notice of a card in the same list, saved or declined", () => {
    const items = [card(cardId), notice(cardId), notice("turn-item:secret-request:other")];
    expect([...secretAnswerNoticeIds(items as never)]).toEqual([notice(cardId).item.id]);
  });

  it("keeps a notice whose card is not loaded, and every other notification", () => {
    const resumed = {
      item: {
        type: "notification",
        id: `turn-item:message:${encodeURIComponent("message:restart-continuation:run-1")}`,
      },
    };
    expect(secretAnswerNoticeIds([notice(cardId), resumed] as never).size).toBe(0);
  });
});

describe("secretRequestFailureMessage", () => {
  it("passes through server errors but hides anything that could echo the payload", () => {
    expect(
      secretRequestFailureMessage(new SecretRequestError({ reason: "already_answered" })),
    ).toBe("This secret request was already answered.");
    expect(secretRequestFailureMessage(new Error('Expected string, got "whsec_1"'))).toBe(
      "Could not answer the request. Try again.",
    );
    expect(secretRequestFailureMessage(undefined)).toBe("Could not answer the request. Try again.");
  });
});

it("keeps scope and expiry in the private answer, accepts never, and validates custom calendar dates", () => {
  expect(
    secretRequestAnswerInput(item, {
      type: "save",
      values: [" obviously-fake "],
      scope: "all",
      expiresAt: null,
    })?.answer,
  ).toEqual({ type: "save", secret: "obviously-fake", scope: "all", expiresAt: null });
  expect(apiKeyExpiryFromDays(30, 100)).toBe(100 + 30 * 86_400_000);
  expect(API_KEY_EXPIRY_PRESETS.slice(-3)).toEqual([
    { label: "90 days", days: 90 },
    { label: "1 year", days: 365 },
    { label: "Never", days: null },
  ]);
  expect(apiKeyExpiryFromDays(365, 100)).toBe(100 + 365 * 86_400_000);
  expect(apiKeyExpiryFromDays(null, 100)).toBeNull();
  expect(apiKeyCustomExpiry("2027-02-30")).toBeNull();
  expect(apiKeyCustomExpiry("not-a-date")).toBeNull();
  expect(apiKeyCustomExpiry("2028-02-29")).toBeGreaterThan(0);
});

it("says on a marked card that commands of the chat get the key, and tells the server so", () => {
  const apiKey = { name: "SIDE_KEY", provider: "OPENROUTER_API_KEY" };
  // A card from before, and an app from before: the provider only, and no word to the server.
  expect(apiKeySentTo(apiKey)).toBe("Sent only to OpenRouter · openrouter.ai");
  expect(apiKeySentTo({ ...apiKey, itself: true })).toBe(
    "Sent to OpenRouter · openrouter.ai. Commands in this chat can also get the key itself.",
  );
  const confirm = { label: "Key", reason: "Routing", apiKey: { ...apiKey, savedId: "side" } };
  expect(secretRequestApproval(confirm, "chat")?.notice).toBe(
    "You already saved this key. SSHCode will send it only to OpenRouter.",
  );
  expect(
    secretRequestApproval({ ...confirm, apiKey: { ...confirm.apiKey, itself: true } }, "chat")
      ?.notice,
  ).toBe(
    "You already saved this key. SSHCode sends it to OpenRouter. Commands in this chat can also get the key itself.",
  );
  const marked = { ...item, apiKey: { ...apiKey, itself: true as const } };
  const answers = [
    { type: "save", values: ["obviously-fake"], scope: "chat" },
    { type: "use-saved", keyId: "side" },
  ] as const;
  for (const answer of answers) {
    expect(secretRequestAnswerInput(marked, answer)?.answer).toMatchObject({ itself: true });
    expect(secretRequestAnswerInput({ ...item, apiKey }, answer)?.answer).not.toHaveProperty(
      "itself",
    );
  }
  expect(secretRequestAnswerInput(marked, { type: "decline" })?.answer).toEqual({
    type: "decline",
  });
});

describe("secretRequestPrivacyNote", () => {
  it("does not promise to hide a value that the agent's commands can read", () => {
    expect(secretRequestPrivacyNote({ apiKey: { name: "PI_KEY" } })).toBe(
      "Stored securely, never shown to the agent",
    );
    expect(secretRequestPrivacyNote({ delivery: "file" })).not.toContain("never shown");
    // An agent may collect a ref's value as a file too.
    expect(secretRequestPrivacyNote({})).not.toContain("never shown");
  });
});

describe("saved keys on a card", () => {
  const key = (id: string, name: string, more: Partial<ApiKeyMetadata> = {}): ApiKeyMetadata => ({
    id,
    name,
    label: name,
    scope: "all",
    threadId: null,
    createdAt: 0,
    expiresAt: null,
    ...more,
  });
  const keys = [
    key("side", "SIDE", { provider: "ANTHROPIC_API_KEY", label: "Side project" }),
    key("main", "MAIN_CLAUDE", { projectKey: { provider: "ANTHROPIC_API_KEY" } }),
    key("same", "PI_ANTHROPIC_API_KEY"),
    key("old", "OLD_CLAUDE", { provider: "ANTHROPIC_API_KEY", expiresAt: 50 }),
    key("gpt", "GPT", { provider: "OPENAI_API_KEY" }),
    key("chat", "PI_ANTHROPIC_API_KEY", { scope: "chat", threadId: ThreadId.make("other") }),
  ];

  it("lists the keys that fit, best match first, by label, provider and expiry", () => {
    const offers = savedKeyOffers({ label: "PI_ANTHROPIC_API_KEY (for Pi)" }, keys, 100);
    expect(offers).toEqual([
      {
        id: "same",
        label: "PI_ANTHROPIC_API_KEY",
        detail: "No provider · Never expires",
      },
      { id: "main", label: "MAIN_CLAUDE", detail: "Anthropic · Never expires" },
      { id: "side", label: "Side project", detail: "SIDE · Anthropic · Never expires" },
    ]);
    const apiKey = { name: "PI_ANTHROPIC_API_KEY", provider: "ANTHROPIC_API_KEY" };
    // A key card approves the key at its provider, so one without a provider is no choice there.
    expect(savedKeyOffers({ label: "Pi", apiKey }, keys, 100).map((o) => o.id)).toEqual([
      "main",
      "side",
    ]);
    expect(savedKeyOffers({ label: "Pi", fields: [{ label: "ID" }] }, keys, 100)).toEqual([]);
    expect(savedKeyOffers({ label: "Pi", apiKey: { ...apiKey, savedId: "x" } }, keys, 1)).toEqual(
      [],
    );
  });

  it("says when tapping a key copies its value instead of approving it", () => {
    expect(savedKeyAction({ apiKey: { name: "PI_KEY" } })).toEqual({ label: "Use" });
    expect(savedKeyAction({ delivery: "file" })).toEqual({
      label: "Copy",
      note: "Copies it to a private file for 24 hours",
    });
    expect(savedKeyAction({})).toMatchObject({ label: "Copy" });
  });

  it("answers with the key's id alone, and asks to confirm a provider instead of a paste", () => {
    const answer = { type: "use-saved" as const, keyId: "side" };
    expect(secretRequestAnswerInput(item, answer)).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer,
    });
    expect(secretRequestAnswerInput({ ...item, fields: [{ label: "ID" }] }, answer)).toBeNull();

    const apiKey = { name: "SIDE_KEY", provider: "OPENROUTER_API_KEY" };
    expect(
      secretRequestApproval({ label: "Key", reason: "Routing", apiKey }, "chat"),
    ).toBeUndefined();
    expect(
      secretRequestApproval(
        { label: "Key", reason: "Routing", apiKey: { ...apiKey, savedId: "side" } },
        "chat",
      ),
    ).toMatchObject({
      heading: "Use SIDE_KEY with OpenRouter?",
      summary: "Routing",
      confirm: "Use this key",
    });
  });
});

describe("composer secret helpers", () => {
  const secretValue = "sk_live_COMPOSER_UNIT_SECRET_849201";

  it("inserts only the {{NAME}} placeholder", () => {
    expect(formatComposerSecretPlaceholder(" STRIPE_API_KEY ")).toBe("{{STRIPE_API_KEY}}");
    expect(formatComposerSecretPlaceholder("STRIPE_API_KEY")).not.toContain(secretValue);
  });

  it("keeps the secret value redacted and out of serialization and validation errors", () => {
    const valid = composerSecretInput(" STRIPE_API_KEY ", ` ${secretValue} `);
    expect("input" in valid).toBe(true);
    if ("input" in valid) {
      expect(valid.name).toBe("STRIPE_API_KEY");
      expect(valid.input.action).toBe("save");
      expect(valid.input.replaceId).toBeNull();
      expect(JSON.stringify(valid)).not.toContain(secretValue);
    }

    const badName = composerSecretInput("lowercase", secretValue);
    expect("error" in badName).toBe(true);
    if ("error" in badName) expect(badName.error).not.toContain(secretValue);

    const sameAsName = composerSecretInput("SAME_NAME", "SAME_NAME");
    expect("error" in sameAsName).toBe(true);

    const withNull = composerSecretInput("GOOD_NAME", `${secretValue}\0tail`);
    expect("error" in withNull).toBe(true);
    if ("error" in withNull) expect(withNull.error).not.toContain(secretValue);
  });

  it("says why a key could not be saved when the owner can act on it", () => {
    expect(apiKeySaveError(new ApiKeyError({ reason: "owner_required" }))).toContain(
      "SSHCode on the computer itself",
    );
    // Written for an agent, so the owner gets the caller's own sentence.
    expect(apiKeySaveError(new ApiKeyError({ reason: "unavailable" }), "Try again.")).toBe(
      "Try again.",
    );
  });

  it("never echoes arbitrary failure messages containing the secret", () => {
    const leaky = new Error(`boom: ${secretValue}`);
    expect(apiKeySaveError(leaky)).not.toContain(secretValue);
    expect(apiKeySaveError({ _tag: "TransportError", message: secretValue })).not.toContain(
      secretValue,
    );
  });
});
