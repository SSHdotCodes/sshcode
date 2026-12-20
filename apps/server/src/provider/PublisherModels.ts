/** Read public facts only. Never interpret an upstream prompt, tool, URL, route,
 * executable or lifecycle flag. Native discovery alone decides what can run. */
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { reportedContextWindow } from "@t3tools/shared/model";

export const publicCatalogs = {
  codex: "https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json",
  openai: "https://developers.openai.com/api/docs/pricing.md",
  claude: "https://platform.claude.com/docs/en/models/overview.md",
  claudePrice: "https://platform.claude.com/docs/en/about-claude/pricing.md",
  google: "https://ai.google.dev/gemini-api/docs/pricing",
  x: "https://docs.x.ai/developers/models.md",
  openrouter: "https://openrouter.ai/api/v1/models",
} as const;
export type Source = keyof typeof publicCatalogs;
export type PublishedFacts = {
  maker: string;
  contextWindow?: number;
  /** USD per million tokens at the standard, short-input tier. Never a subscription bill. */
  prices?: { input: number; output: number; cachedInput?: number };
};
export const readCatalog = (key: Source) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const req = HttpClientRequest.get(publicCatalogs[key]).pipe(
      HttpClientRequest.setHeader("accept", "text/markdown,application/json;q=0.9,text/html;q=0.7"),
      HttpClientRequest.setHeader("user-agent", "SSHCode"),
    );
    const response = yield* client.execute(req);
    if (response.status !== 200) return;
    const body = yield* collectUint8StreamText({
      stream: response.stream,
      maxBytes: 4 * 1024 * 1024,
    });
    if (!body.truncated) return body.text;
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => undefined),
  );

const cents = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100_000;
const windowTokens = (v: string = "") => {
  const n = /^([\d,]+(?:\.\d+)?)([MK]?)\s*(?:tokens?)?$/i.exec(v.trim());
  if (!n) return;
  const size =
    Number(n[1]!.replaceAll(",", "")) * ({ M: 1_000_000, K: 1000 }[n[2]!.toUpperCase()] ?? 1);
  return reportedContextWindow({ contextWindow: size });
};
function prices(a?: number, b?: number, c?: number) {
  return a !== undefined && b !== undefined && cents(a) && cents(b)
    ? { input: a, output: b, ...(c !== undefined && cents(c) ? { cachedInput: c } : {}) }
    : undefined;
}
function usd(v?: string) {
  const m = /^\$(\d+(?:\.\d+)?)(?:\s*\/\s*MTok)?(?:<sup>\d+<\/sup>)?$/i.exec(v ?? "");
  return m ? Number(m[1]) : undefined;
}
const lines = (raw: string) =>
  raw
    .split("\n")
    .filter((l) => l.startsWith("|") && l.length < 8192)
    .map((l) =>
      l
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
const clean = (x: unknown) =>
  typeof x === "string" && /^[a-z0-9][a-z0-9_.-]{1,98}$/i.test(x) ? x.toLowerCase() : "";
const row = (x: unknown): Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
const array = (raw: string, key: string) => {
  try {
    const data = row(JSON.parse(raw))[key];
    return Array.isArray(data) ? data.slice(0, 10000).map(row) : [];
  } catch {
    return [];
  }
};
function claudeFields(
  info: string,
  price: string,
  put: (slug: string, maker: string, tokens?: number, prices?: PublishedFacts["prices"]) => void,
) {
  const costs = new Map<string, PublishedFacts["prices"]>();
  let standard = false;
  for (const cells of lines(price)) {
    const title = cells[0] ?? "";
    if (title === "Model") {
      standard = cells[1] === "Base input tokens" && cells[5] === "Output tokens";
      continue;
    }
    if (!standard) continue;
    const label = title.split(" (")[0]!;
    if (!costs.has(label)) costs.set(label, prices(usd(cells[1]), usd(cells[5]), usd(cells[4])));
  }
  let names: string[] = [],
    ids: string[] = [];
  for (const cells of lines(info)) {
    const field = cells[0] ?? "";
    if (field === "Feature") {
      names = cells;
      ids = [];
    }
    if (field === "Claude API ID") {
      ids = cells.map((c) => clean(c.replaceAll("`", "")));
      ids.forEach((id, i) => {
        if (id.startsWith("claude-")) put(id, "Anthropic", undefined, costs.get(names[i] ?? ""));
      });
    }
    if (/context window/i.test(field)) {
      ids.forEach((id, i) => {
        if (id.startsWith("claude-")) put(id, "Anthropic", windowTokens(cells[i]));
      });
      ids = [];
    }
  }
}

export function publishedInfo(docs: Partial<Record<Source, string>>) {
  const index = new Map<string, PublishedFacts>();
  const put = (slug: string, maker: string, tokens?: number, rates?: PublishedFacts["prices"]) => {
    if (!slug) return;
    const previous = index.get(slug);
    index.set(slug, {
      maker,
      ...previous,
      ...(tokens && !previous?.contextWindow ? { contextWindow: tokens } : {}),
      ...(rates && !previous?.prices ? { prices: rates } : {}),
    });
  };
  for (const item of array(docs.codex ?? "", "models")) {
    const slug = clean(item.slug);
    if (/^(gpt-|o\d)/.test(slug)) put(slug, "OpenAI", reportedContextWindow(item));
  }
  let standard = false;
  for (const cells of lines(
    (docs.openai ?? "").split(/\n(?:#+ )?(?:Priority|Batch|Flex)\s*\n/i, 1)[0] ?? "",
  )) {
    const slug = clean(cells[0]);
    if (slug === "model") {
      standard =
        /^(?:Short context )?input$/i.test(cells[1] ?? "") &&
        /^(?:Short context )?output$/i.test(cells[2] ?? "");
      continue;
    }
    if (standard && /^(gpt-|o\d)/.test(slug))
      put(slug, "OpenAI", undefined, prices(usd(cells[1]), usd(cells[2]), usd(cells[3])));
  }
  claudeFields(docs.claude ?? "", docs.claudePrice ?? "", put);
  for (const cells of lines(docs.x ?? "")) {
    const label = cells[0]?.split(" (")[0];
    const slug = clean(label);
    if (slug.startsWith("grok-") && !/≥|>/.test(cells[0] ?? ""))
      put(slug, "xAI", windowTokens(cells[1]), prices(usd(cells[2]), usd(cells[4]), usd(cells[3])));
  }
  for (const section of (docs.google ?? "").split(/^## /m)) {
    const id = clean(/^[^\n]{1,100}\{#(gemini-[a-z0-9.-]+)\}/i.exec(section)?.[1]);
    if (!id) continue;
    const terms = section.split(/\nBatch\s*\n/i, 1)[0] ?? "";
    const n = /\b(\d+(?:\.\d+)?[MK])[- ]token context window/i.exec(terms)?.[1];
    const rows = terms
      .split("\n")
      .map((x) => x.trim())
      .filter((x) => x && !x.startsWith("<"));
    const paid = (label: string) => {
      const i = rows.findIndex((x) => x.startsWith(label));
      return i !== -1 && rows.slice(0, i).some((x) => x.includes("per 1M tokens in USD"))
        ? usd(rows[i + 2])
        : undefined;
    };
    put(
      id,
      "Google",
      windowTokens(n),
      prices(paid("Input price"), paid("Output price"), paid("Context caching price")),
    );
  }
  for (const model of array(docs.openrouter ?? "", "data")) {
    const id = typeof model.id === "string" ? model.id : "";
    const [vendor, slug, ...extra] = id.split("/");
    if (!clean(slug) || !clean(vendor) || extra.length) continue;
    const price = row(model.pricing);
    const perMillion = (x: unknown) =>
      typeof x === "string" && /^\d{1,6}(?:\.\d{1,16})?(?:e-\d{1,2})?$/.test(x)
        ? Number(x) * 1_000_000
        : undefined;
    put(
      "openrouter/" + id,
      vendor!,
      reportedContextWindow(model),
      prices(
        perMillion(price.prompt),
        perMillion(price.completion),
        perMillion(price.input_cache_read),
      ),
    );
  }
  return index;
}
