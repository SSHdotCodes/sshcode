import { type ApiKeyMetadata, EnvironmentId, projectProviders, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  availableProjectKeys,
  keyUsageLines,
  mergeKeyUsage,
  projectExpiry,
  projectDraft,
  projectEdit,
  projectKeyRows,
  projectPickerSource,
  providerSections,
  projectKeyLabel,
  wipeKeyEdit,
} from "./projectKeys.ts";

const day = 86400000,
  now = day * 100;
const make = (name: string, patch: Partial<ApiKeyMetadata> = {}): ApiKeyMetadata => ({
  name,
  label: name,
  id: name,
  scope: "all",
  threadId: null,
  expiresAt: null,
  createdAt: 1,
  ...patch,
});
it("keeps legacy copies read-only with a missing, ambiguous, mismatched or stale Mac", () => {
  const record = make("EXAMPLE_KEY", { storedOn: "Mac", macManaged: true });
  const owner = { environmentId: EnvironmentId.make("mac"), data: [record] };
  const rows = [{ ...record, storedOn: "Remote" as const, originalMacCopy: true as const }];
  expect(projectPickerSource(rows, [owner])).toEqual({ mac: owner.environmentId, keys: [record] });
  // Approvals stay those of the computer the page shows, where Revoke goes.
  const grant = {
    id: "00000000-0000-4000-8000-000000000001",
    chat: { device: "Remote" as const, id: ThreadId.make("chat"), title: "Chat" },
    at: 1,
    provider: "OPENAI_API_KEY",
    endpoint: null,
  };
  const approved = rows.map((row) => ({ ...row, projectPermissions: [grant] }));
  const other = { ...grant, id: "00000000-0000-4000-8000-000000000002" };
  const onMac = { ...owner, data: [{ ...record, projectPermissions: [other] }] };
  expect(projectPickerSource(approved, [onMac]).keys[0]?.projectPermissions).toEqual([grant]);
  expect(projectPickerSource(rows, [onMac]).keys[0]?.projectPermissions).toBeUndefined();
  // A default's approvals are the Mac's, so one revoked there is gone before the next sync.
  const asDefault = { projectKey: { provider: "OPENAI_API_KEY" } };
  expect(
    projectPickerSource(
      approved.map((row) => ({ ...row, ...asDefault })),
      [{ ...owner, data: [{ ...record, ...asDefault }] }],
    ).keys[0]?.projectPermissions,
  ).toBeUndefined();
  expect(
    projectPickerSource(rows, [owner, { ...owner, environmentId: EnvironmentId.make("other") }]),
  ).toEqual({ keys: rows });
  for (const data of [
    null,
    [],
    [{ ...record, expiresAt: 42 }],
    [{ ...record, id: "different" }],
    [{ ...record, projectKey: { provider: "OPENAI_API_KEY" } }],
    [{ ...record, storedOn: "Remote" as const }],
  ]) {
    expect(projectPickerSource(rows, [{ ...owner, data }])).toEqual({ keys: rows });
  }
});
it("starts every provider at Choose, even when exact names and Gemini Ultra are saved", () => {
  const saved = [...projectProviders.map((p) => make(p.provider)), make("GEMINI_API_KEY_AUTO")];
  const { rows, other } = projectKeyRows(saved, now);
  expect(rows).toHaveLength(projectProviders.length);
  expect(other).toEqual(saved);
  for (const row of rows) {
    expect(row.item).toBeUndefined();
    expect(row).not.toHaveProperty("rule");
    expect(projectDraft(row, saved)).not.toHaveProperty("note");
    expect(projectDraft(row, saved).selected).toBe("");
  }
});
it("includes a year only for a different local calendar year, even across midnight", () => {
  const before = Date.parse("2026-12-31T23:58:00");
  const next = Date.parse("2027-01-01T00:02:00");
  const key = make("EXAMPLE", { expiresAt: next });
  expect(projectExpiry(key, before)).toMatchObject({
    warning: true,
    expiry: expect.stringContaining("2027"),
  });
  expect(projectExpiry(key, next).expiry).not.toContain("2027");
  expect(projectExpiry(make("OVER", { expiresAt: before }), next).expiry).toMatch(/Expired .*2026/);
  const sameDay = Date.parse("2026-12-16T19:04:00");
  expect(projectExpiry(make("YEAR", { expiresAt: sameDay + 365 * day }), sameDay)).toMatchObject({
    warning: false,
    expiry: expect.stringContaining("2027"),
  });
  expect(projectExpiry(make("OPEN"), sameDay)).toEqual({ warning: false, expiry: "Never expires" });
});
it("keeps a saved expiry unless explicitly edited, refusing a stale editor", () => {
  const saved = make("JUDGE_KEY", { expiresAt: now + day });
  const draft = {
    ...projectDraft(projectKeyRows([saved], now).rows[1], [saved]),
    selected: saved.id,
  };
  expect(projectEdit(draft, [saved], "")).not.toHaveProperty("expiry");
  const expiry = { previous: saved.expiresAt, expiresAt: null };
  expect(projectEdit({ ...draft, expiry }, [saved], "")).toMatchObject({
    action: "assign",
    expiry,
  });
  expect(projectEdit({ ...draft, expiry }, [{ ...saved, expiresAt: now + 2 * day }], "")).toMatch(
    /expiry changed/,
  );
});
it("shows stable defaults, owner-selected extras and a week warning", () => {
  const key = { provider: "OPENAI_API_KEY" };
  const data = [
    make("LOCAL_CHAT", { scope: "chat" }),
    make("GEMINI_API_KEY_AUTO"),
    make("UNASSIGNED"),
    make("SECOND", { projectKey: { ...key, account: "Personal" } }),
    make("FIRST", { projectKey: key, expiresAt: now + day * 7 }),
  ];
  const { rows, other } = projectKeyRows(data, now);
  expect(rows.map((x) => x.title)).toEqual([
    "Anthropic",
    "OpenAI",
    "OpenAI · Personal",
    "Google Gemini",
    "OpenRouter",
    "OpenCode Zen",
    "MiniMax",
    "Mistral",
    "xAI",
    "DeepSeek",
    "Hugging Face",
    "GitHub",
    "Vast.ai",
    "Modal",
    "RunPod",
    "Together",
    "Fireworks",
    "Groq",
    "Cerebras",
    "Replicate",
    "fal",
    "ElevenLabs",
    "Exa",
    "Perplexity",
    "Cloudflare",
    "Vercel",
    "Moonshot (Kimi)",
    "Alibaba DashScope (Qwen)",
    "Z.ai (GLM)",
    "StepFun",
    "Cohere",
    "Weights & Biases",
  ]);
  expect(rows[1]?.warning).toBe(true);
  expect(projectKeyRows(data, now - 1).rows[1]?.warning).toBe(false);
  expect(other.map((x) => x.id)).toEqual(["LOCAL_CHAT", "GEMINI_API_KEY_AUTO", "UNASSIGNED"]);
  const draft = projectDraft(rows[1], data, true);
  expect(draft.account).toBe("Account 2");
  expect(availableProjectKeys(data, draft).map((k) => k.id)).toEqual(["UNASSIGNED"]);
  expect(projectEdit({ ...draft, selected: "UNASSIGNED" }, data, "")).toMatchObject({
    action: "assign",
    previous: null,
    replaceId: null,
    projectKey: { provider: "OPENAI_API_KEY", account: "Account 2" },
  });
  expect(projectEdit({ ...draft, account: "personal", selected: "UNASSIGNED" }, data, "")).toEqual(
    expect.any(String),
  );
});
it("never preselects a lookalike or changes a keyed issuer, and supports a named HTTPS provider", () => {
  const keys = [
    make("CUSTOM_SEED"),
    make("JUDGE_OPENAI_KEY"),
    make("ANTHROPIC_API_KEY"),
    make("GEMINI_API_KEY_AUTO", { projectKey: null }),
  ];
  const { rows } = projectKeyRows(keys, now);
  const draft = projectDraft(rows[1], keys);
  expect(draft.selected).toBe("");
  expect(availableProjectKeys(keys, draft).map((x) => x.name)).toEqual([
    "CUSTOM_SEED",
    "JUDGE_OPENAI_KEY",
  ]);
  const add = {
    ...projectDraft(undefined, keys),
    selected: "CUSTOM_SEED",
    provider: { title: "Extra", provider: "EXTRA_API_KEY", origin: "https://example.test" },
  };
  const result = projectEdit(add, keys, "");
  expect(result).toMatchObject({
    action: "assign",
    projectKey: { custom: { title: "Extra", origin: "https://example.test" } },
  });
  for (const invalid of [
    "http://example.test",
    "https://example.test/path",
    "https://owner@example.test",
    "https://example.test/?bad=true",
  ]) {
    expect(
      projectEdit({ ...add, provider: { ...add.provider, origin: invalid } }, keys, ""),
    ).toEqual(expect.any(String));
  }
  expect(projectEdit({ ...add, provider: projectProviders[0]! }, keys, "")).toEqual(
    expect.any(String),
  );
});
it("distinguishes unknown amounts, actual zero, partial prices and retries across devices", () => {
  const example = {
    projectId: "1",
    name: "Example",
    lastAt: 60,
    requests: 1,
    failed: 0,
    charged: 0,
    costUsd: 0,
  };
  const a = make("EXAMPLE", { storedOn: "Mac", projectUsage: [example] });
  const b = make("EXAMPLE", { storedOn: "Remote", projectUsage: [{ ...example, charged: 1 }] });
  expect(keyUsageLines(a)[0]?.line).toContain("Cost unavailable");
  expect(keyUsageLines(b)[0]?.line).toContain("$0.00");
  const merged = mergeKeyUsage(a, [a, b, b, { ...a, id: "old" }]);
  expect(keyUsageLines(merged)[0]?.line).toBe("Example · 2 requests · $0.00 on 1 priced");
});

it("shows chosen providers ahead of a collapsed, unselected catalog without guessing by name", () => {
  const saved = make("VAST_API_KEY");
  const keys = [
    saved,
    make("ONE", { projectKey: { provider: "GROQ_API_KEY" } }),
    make("VERCEL_AI_GATEWAY_ARENA_PROBE"),
  ];
  const { chosen, more } = providerSections(projectKeyRows(keys, now).rows);
  expect(chosen.map((r) => r.title)).toEqual(["Groq"]);
  expect(more).toHaveLength(30);
  const vast = projectDraft(
    more.find((r) => r.title === "Vast.ai"),
    keys,
  );
  expect(vast.selected).toBe("");
  expect(availableProjectKeys(keys, vast)).toEqual([saved]);
  expect(projectEdit({ ...vast, selected: saved.id }, keys, "")).toMatchObject({
    action: "assign",
    id: saved.id,
    projectKey: { provider: "VAST_API_KEY" },
  });
  const vercel = projectDraft(
    more.find((r) => r.title === "Vercel"),
    keys,
  );
  expect(availableProjectKeys(keys, vercel)).toEqual([]);
  for (const row of more.filter((r) => r.title !== "Modal")) {
    const draft = projectDraft(row, []);
    const edit = projectEdit({ ...draft, kind: "paste" }, [], "dummy-local-example");
    expect(edit, row.title).toMatchObject({
      action: "add-project",
      projectKey: { provider: row.key.provider },
    });
    if (typeof edit !== "string") wipeKeyEdit(edit);
  }
});
it("represents a Modal ID and secret as one choice, preserving both expiries unless changed", () => {
  const key = { pairId: "11111111-1111-4111-8111-111111111111" };
  const id = make("MODAL_TOKEN_ID", { expiresAt: now + day });
  const token = make("MODAL_TOKEN_SECRET", { expiresAt: now + 20 * day });
  const keys = [id, token];
  const row = projectKeyRows(keys, now).rows.find((r) => r.title === "Modal");
  const draft = projectDraft(row, keys);
  expect(availableProjectKeys(keys, draft, true)).toEqual([id]);
  expect(availableProjectKeys(keys, draft)).toEqual([token]);
  expect(projectEdit({ ...draft, selected: token.id }, keys, "")).toEqual(expect.any(String));
  expect(projectEdit({ ...draft, selectedTokenId: id.id, selected: token.id }, keys, "")).toEqual({
    action: "modal-default",
    previous: null,
    selection: {
      kind: "saved",
      tokenId: { id: id.id, expiresAt: id.expiresAt },
      tokenSecret: { id: token.id, expiresAt: token.expiresAt },
    },
  });
  const pair = keys.map((item) => ({ ...item, projectKey: { ...key, provider: item.name } }));
  const result = projectKeyRows(pair, now);
  const { chosen } = providerSections(result.rows);
  expect(result.other).toHaveLength(0);
  expect(chosen).toHaveLength(1);
  expect(chosen[0]).toMatchObject({
    warning: true,
    title: "Modal",
    tokenId: id,
    item: token,
    expiry: projectExpiry(id, now).expiry,
  });
  expect(projectKeyLabel(chosen[0]!)).toContain("MODAL_TOKEN_ID");
  expect(projectEdit(projectDraft(chosen[0], pair), pair, "", true)).toMatchObject({
    action: "modal-default",
    previous: key.pairId,
    selection: { kind: "clear" },
  });
  for (const part of pair) {
    const incomplete = providerSections(projectKeyRows([part], now).rows).chosen;
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]?.incomplete).toBe(true);
    expect(projectEdit(projectDraft(incomplete[0], [part]), [part], "")).toEqual(
      expect.any(String),
    );
  }
});
