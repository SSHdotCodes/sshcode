import { expect, it } from "vite-plus/test";
import { ApiKeyName, ThreadId, type ProjectKeyAccess } from "@t3tools/contracts";

import { cardText, sameSecretCard, secretCardId, secretCardRequestId } from "./SecretCards.ts";

it("finds the clientRequestId a card was asked with", () => {
  const thread = ThreadId.make("thread:delegated:1");
  for (const id of ["release-webhook", "with: colon / 50%", "\ud800 lone"]) {
    expect(secretCardRequestId(secretCardId(thread, id, false))).toBe(id);
    expect(secretCardRequestId(secretCardId(thread, id, true))).toBe(id);
  }
});

const name = "AUTOPILOT_ANTHROPIC_API_KEY";
it.each([
  [name, `${name} (file delivery for Pi)`, true],
  [`Paste ${name}`, `${name} for the Pi server`, true],
  [name, "PI_ANTHROPIC_API_KEY", false],
  [name, `${name} and OPENAI_API_KEY`, false],
  ["GitHub token", "github  Token", true],
  ["GitHub token", "GitHub token (for the CLI)", true],
  // Two asides that differ may name two secrets, whether or not the variable is the same.
  ["GitHub token (staging)", "GitHub token (production)", false],
  ["GH_TOKEN (staging)", "GH_TOKEN (production)", false],
  ["GH_TOKEN (staging) for Pi", "GH_TOKEN [production] for Pi", false],
  ["GH_TOKEN (staging)", "gh token (Staging)", false],
  ["GH_TOKEN (staging)", "Paste GH_TOKEN ( Staging )", true],
  // Naming the variable in brackets adds nothing to tell two secrets apart.
  ["GitHub token (GH_TOKEN)", "GH_TOKEN (for Pi)", true],
  ["GitHub token", "GitLab token", false],
  // A name every service uses says nothing about which one this is.
  ["Stripe WEBHOOK_SECRET", "GitHub WEBHOOK_SECRET", false],
  ["(one)", "(two)", false],
])("%s and %s ask for the same secret: %s", (a, b, same) => {
  expect(sameSecretCard({ label: a }, { label: b })).toBe(same);
  expect(sameSecretCard({ label: b }, { label: a })).toBe(same);
});

it("shortens a card's text to one line that hides and reorders nothing", () => {
  expect(cardText("GitHub  token\n(for Pi)", 160)).toBe("GitHub token (for Pi)");
  // A right-to-left override would show "nekot terces" as "secret token".
  expect(cardText("\u202enekot\u2066 \u0007terces\u200b\u001b[0m\u2069", 160)).toBe(
    "nekot terces[0m",
  );
  // Zero-width joiners between Latin letters cannot disguise words on an approval card.
  expect(cardText("OpenAI pass\u200dword key & GitHub web\u200chook token", 160)).toBe(
    "OpenAI password key & GitHub webhook token",
  );
  expect(cardText("توکن می\u200cخواهم 👩‍💻", 160)).toBe("توکن می\u200cخواهم 👩‍💻");
  expect(cardText("a".repeat(160), 160)).toBe("a".repeat(160));
  expect(cardText("a".repeat(161), 160)).toBe(`${"a".repeat(159)}…`);
  expect(cardText(`${"a".repeat(8)} ${"🔑".repeat(9)}`, 10)).toBe(`${"a".repeat(8)}…`);
  expect(cardText("🔑".repeat(11), 10)).toBe(`${"🔑".repeat(9)}…`);
  expect(cardText("\u200b\u202e", 160)).toBe("");
});

it("never matches other fields, key names, providers or approvals", () => {
  const fields = [{ label: "Token ID" }, { label: "Token secret" }];
  const label = "Modal token";
  expect(sameSecretCard({ label, fields }, { label, fields: [...fields] })).toBe(true);
  expect(sameSecretCard({ label, fields }, { label })).toBe(false);
  expect(sameSecretCard({ label, fields }, { label, fields: fields.toReversed() })).toBe(false);

  const apiKey = { name: ApiKeyName.make("PI_KEY"), provider: "OPENAI_API_KEY" };
  expect(sameSecretCard({ label: "a", apiKey }, { label: "b", apiKey: { ...apiKey } })).toBe(true);
  expect(sameSecretCard({ label: "PI_KEY", apiKey }, { label: "PI_KEY" })).toBe(false);
  expect(
    sameSecretCard({ label, apiKey }, { label, apiKey: { ...apiKey, provider: "GROQ_API_KEY" } }),
  ).toBe(false);

  const access = (title: string, id: string): ProjectKeyAccess => ({
    chat: { device: "Mac", id: ThreadId.make("thread"), title },
    keys: [
      {
        name: "PI_KEY",
        variable: "OPENAI_API_KEY",
        savedAs: "PI_KEY",
        id,
        title: "OpenAI",
        endpoint: "https://api.openai.com",
        once: false,
      },
    ],
  });
  const card = (title: string, id: string) => ({
    label,
    apiKey: { name: "PI_KEY", access: access(title, id) },
  });
  // Renaming the chat does not make it another approval; rotating the key does.
  expect(sameSecretCard(card("Old", "1"), card("New", "1"))).toBe(true);
  expect(sameSecretCard(card("Old", "1"), card("Old", "2"))).toBe(false);
  expect(sameSecretCard(card("Old", "1"), { label, apiKey })).toBe(false);
});
