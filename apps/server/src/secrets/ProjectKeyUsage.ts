// @effect-diagnostics nodeBuiltinImport:off -- The on-disk counter uses no-follow descriptors. Only aggregate metadata enters it.
import {
  ProjectKeyUsage,
  type ApiKeyMetadata,
  type ApiKeyConnection,
  type ApiKeyDevice,
} from "@t3tools/contracts";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";

export type ProjectIdentity = { readonly id: string; readonly name: string };
export type ProjectReceipt = {
  readonly launch?: true;
  readonly failed: boolean;
  readonly cost?: number | undefined;
};
export interface RequestProject extends ProjectIdentity {
  readonly record: (receipt: ProjectReceipt) => Promise<void>;
}

// Local names aren't URLs, billing IDs or user IDs. Never construct a public ranking
// page or change the billed OpenAI project from a title. Honor an explicit project
// ID or public application origin only on its own provider's API.
export function tagProject(
  url: URL,
  client: Record<string, string | string[] | undefined>,
  headers: Headers,
  name: string,
) {
  const label = name
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  if (!label || /(?:https?:|[\\/]|@|[A-Za-z0-9_-]{38,})/i.test(label)) return;
  if (url.origin === "https://openrouter.ai") {
    headers.set("X-Title", label);
    const ref = client["http-referer"];
    if (typeof ref === "string") {
      const site = URL.parse(ref);
      if (site?.protocol === "https:" && (ref === site.origin || ref === site.origin + "/"))
        headers.set("HTTP-Referer", site.origin);
    }
  } else if (url.origin === "https://api.openai.com") {
    const id = client["openai-project"];
    if (typeof id === "string" && /^proj_[a-zA-Z0-9_-]{1,120}$/.test(id))
      headers.set("OpenAI-Project", id);
    const tag = label.replace(/[^a-zA-Z0-9._-]+/g, "-");
    headers.set("X-Client-Request-Id", tag + "-" + NodeCrypto.randomUUID());
  }
}

const LIMIT = 512 * 1024;
const costSchema = Schema.fromJsonString(
  Schema.Struct({
    usage: Schema.Struct({ cost: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)) }),
  }),
);
const decodeCost = Schema.decodeUnknownOption(costSchema);
// Only a documented, top-level amount from the provider counts. Never estimate from
// token counts, add up multiple frames, or parse a model's text for billing data.
export function observeCost(url: URL, type: string | undefined) {
  if (
    url.origin !== "https://openrouter.ai" ||
    !/^\/api\/v1\/(?:chat\/completions|completions|responses)$/.test(url.pathname)
  )
    return;
  const streaming = type === "text/event-stream";
  if (!streaming && type !== "application/json") return;
  let tail = "",
    skip = false,
    cost: number | undefined;
  const decoder = new TextDecoder();
  function amount(line: string) {
    if (streaming && !line.startsWith("data:")) return;
    const data = streaming ? line.slice(5).trim() : line;
    if (!data.includes('"usage"') || !data.includes('"cost"')) return;
    const decoded = decodeCost(data);
    if (decoded._tag === "Some") cost = decoded.value.usage.cost;
  }
  return {
    push(chunk: Uint8Array) {
      if (skip && !streaming) return;
      const text = decoder.decode(chunk, { stream: true });
      const parts = streaming ? text.split("\n") : [text];
      for (const [i, part] of parts.entries()) {
        if (!skip) {
          if (tail.length + part.length > LIMIT) {
            tail = "";
            skip = true;
          } else tail += part;
        }
        if (streaming && i < parts.length - 1) {
          if (!skip) amount(tail);
          tail = "";
          skip = false;
        }
      }
    },
    end() {
      if (!skip) amount(tail + decoder.decode());
      tail = "";
      return cost;
    },
  };
}

const Counters = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String, ...ProjectKeyUsage.fields })).check(
    Schema.isMaxLength(1024),
  ),
);
const load = Schema.decodeUnknownSync(Counters);
const encode = Schema.encodeSync(Counters);
type Counters = ReturnType<typeof load>;
async function read<T>(
  file: string,
  decode: (raw: string) => T,
  limit = 2 * 1024 * 1024,
): Promise<T | undefined> {
  const fd = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return;
    throw new Error("usage");
  });
  if (!fd) return;
  try {
    const s = await fd.stat();
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      (process.getuid && s.uid !== process.getuid()) ||
      (process.getuid && s.mode & 0o077) ||
      s.size > limit
    )
      throw new Error("usage");
    return decode(await fd.readFile("utf8"));
  } finally {
    await fd.close();
  }
}

// One local receipt per approved single-key job. Neither a path nor an identifier
// supplied by a job can redirect this read or charge a different credential.
export function jobUsageFilename(id: string, b: ApiKeyConnection) {
  const slug = NodeCrypto.createHash("sha256")
    .update([id, b.device, b.kind, b.tool, b.variable, b.target, b.argsDigest].join("\0"))
    .digest("hex");
  return "project-job-" + slug + ".json";
}
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const decodeJob = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9 ._()-]{0,63}$/)),
        requests: count,
        charged: count,
        failed: count,
        lastAt: count,
        costUsd: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1e9 })),
      }),
    ).check(Schema.isMaxLength(16)),
  ),
);
async function fromJob(root: string, id: string, b: ApiKeyConnection): Promise<ProjectKeyUsage[]> {
  const file = jobUsageFilename(id, b);
  const rows = await read(NodePath.join(root, file), decodeJob, 16384);
  const names = new Set<string>();
  return (rows ?? []).map((row) => {
    if (
      !row.requests ||
      row.charged > row.requests ||
      row.failed > row.requests ||
      (!row.charged && row.costUsd) ||
      names.has(row.name)
    )
      throw new Error("usage");
    names.add(row.name);
    return {
      ...row,
      projectId: "job:" + b.tool + ":" + b.variable + ":" + row.name,
      name: row.name + " (job)",
    };
  });
}
export function makeProjectKeyUsage(file: string, device?: ApiKeyDevice) {
  let pending = Promise.resolve(),
    missed = false;
  async function save(id: string, project: ProjectIdentity, result: ProjectReceipt, at: number) {
    const rows = (await read(file, load)) ?? [];
    const same = (r: Counters[number]) => r.id === id && r.projectId === project.id;
    const prev = rows.find(same);
    const total = {
      id,
      projectId: project.id,
      name: project.name.slice(0, 120),
      lastAt: at,
      requests: (prev?.requests ?? 0) + Number(!result.launch),
      ...(prev?.launches || result.launch
        ? { launches: (prev?.launches ?? 0) + Number(!!result.launch) }
        : {}),
      failed: (prev?.failed ?? 0) + Number(result.failed),
      charged: (prev?.charged ?? 0) + Number(result.cost !== undefined),
      costUsd: (prev?.costUsd ?? 0) + (result.cost ?? 0),
    };
    const next = [total, ...rows.filter((r) => !same(r))].slice(0, 1024);
    const tmp = file + "." + NodeCrypto.randomUUID() + ".tmp";
    const fd = await NodeFSP.open(tmp, "wx", 0o600);
    try {
      try {
        await fd.writeFile(encode(next));
        await fd.sync();
      } finally {
        await fd.close();
      }
      await NodeFSP.rename(tmp, file);
    } finally {
      await NodeFSP.unlink(tmp).catch(() => {});
    }
  }
  return {
    forRequest(id: string, project: ProjectIdentity): RequestProject {
      return {
        ...project,
        record(result) {
          const at = Effect.runSync(Clock.currentTimeMillis);
          pending = pending
            .then(() => save(id, project, result, at))
            .catch(() => {
              missed = true;
            });
          return pending;
        },
      };
    },
    async withUsage(items: readonly ApiKeyMetadata[]): Promise<readonly ApiKeyMetadata[]> {
      await pending;
      const rows =
        (await read(file, load).catch(() => {
          missed = true;
          return [];
        })) ?? [];
      const result: ApiKeyMetadata[] = [];
      for (const item of items) {
        const usage: ProjectKeyUsage[] = rows
          .filter((r) => r.id === item.id)
          .map(({ projectId, name, charged, requests, launches, failed, costUsd, lastAt }) => ({
            projectId,
            name,
            charged,
            requests,
            ...(launches ? { launches } : {}),
            failed,
            costUsd,
            lastAt,
          }));
        let incomplete = missed;
        for (const b of item.connections ?? []) {
          if (!device || b.kind !== "job" || b.device !== device) continue;
          try {
            usage.push(...(await fromJob(NodePath.dirname(file), item.id, b)));
          } catch {
            incomplete = true;
          }
        }
        result.push({
          ...item,
          ...(usage.length ? { projectUsage: usage } : {}),
          ...(incomplete ? { projectUsageUnavailable: true as const } : {}),
        });
      }
      return result;
    },
  };
}
