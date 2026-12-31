import {
  proposalSubject,
  savedKeyProvider,
  spokenKeyName,
  type ApiKeyConnection,
  type ApiKeyMetadata,
  type ApiKeyProposal,
  type ApiKeyRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

import type { ApiKeyStore } from "./ApiKeyStore.ts";
import { sameConnectionSlot } from "./ApiKeyLedger.ts";
import { quoteCommand } from "./ToolDestination.ts";

/** An unanswered request ends by itself after a day. */
export const CONNECT_REQUEST_TTL_MS = 86_400_000;

type Proposal = Omit<ApiKeyConnection, "argsDigest" | "optionsDigest" | "resolved">;
/** An agent names the program or address. What follows from that is filled in for it. */
export function completeConnection(
  {
    target,
    ...given
  }: { readonly target: string } & { readonly [K in keyof Proposal]?: Proposal[K] | undefined },
  args: readonly string[],
  name: string,
  here: ApiKeyConnection["device"] | undefined,
): Proposal {
  const { device = here ?? "Remote", kind = target.startsWith("https:") ? "api" : "command" } =
    given;
  const connection = { ...given, target, device, kind, variable: given.variable ?? name };
  if (kind === "api") return { ...connection, tool: "api", variable: "API_KEY", delivery: "env" };
  const tool =
    given.tool ??
    (proposalSubject({ connection: { kind: "command", target, tool: "" }, args })
      .replace(/[^A-Za-z0-9_:@.-]+/g, "-")
      .replace(/^[^A-Za-z0-9_]+/, "")
      .slice(0, 128) ||
      "tool");
  return { ...connection, tool, delivery: given.delivery ?? "env" };
}

/** What a chat that asks has to know of the other requests for the same key. */
export type ConnectRequests = {
  /** What the owner allowed this chat before. */
  readonly mine: ReadonlyArray<ApiKeyConnection>;
  /** What other chats ask for on cards that are still open. */
  readonly asked: ReadonlyArray<ApiKeyConnection>;
};

/**
 * The tool name for a command whose agent named none. A name stands for one command per variable,
 * so allowing a second one under it ends the first. A script that other chats run from their own
 * folders therefore gets a number, and only the chat that changes its own command replaces it.
 */
export function freeToolName(
  connection: ApiKeyConnection,
  connected: ReadonlyArray<ApiKeyConnection>,
  { mine, asked }: ConnectRequests,
): ApiKeyConnection {
  const names = [
    connection,
    ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
      ...connection,
      tool: `${connection.tool.slice(0, 125)}-${n}`,
    })),
  ];
  const others = [...connected.filter((c) => !mine.some((own) => Equal.equals(own, c))), ...asked];
  return (
    // The very same command has a name already.
    names.find((name) => [...connected, ...asked].some((c) => Equal.equals(c, name))) ??
    names.find((name) => !others.some((c) => sameConnectionSlot(c, name))) ??
    connection
  );
}

/** Pins what an agent proposed for the chat that asks, as `propose` does, under a name of its own. */
export const proposeFor = <E>(
  propose: NonNullable<ApiKeyStore["Service"]["propose"]>,
  others: Effect.Effect<ConnectRequests, E>,
  key: Pick<ApiKeyMetadata, "id" | "connections">,
  {
    given,
    proposal,
    args,
    publicOptions,
  }: {
    readonly given: { readonly tool?: string | undefined };
    readonly proposal: Proposal;
    readonly args: readonly string[];
    readonly publicOptions?: Parameters<typeof propose>[3];
  },
) =>
  Effect.gen(function* () {
    const pinned = yield* propose(key.id, proposal, args, publicOptions);
    // An MCP server and a harness are found by their names, and an address has none.
    if (given.tool !== undefined || !["command", "service", "job"].includes(pinned.kind))
      return pinned;
    const { tool } = freeToolName(pinned, key.connections ?? [], yield* others);
    return tool === pinned.tool
      ? pinned
      : yield* propose(key.id, { ...proposal, tool }, args, publicOptions);
  });

/** A newer request of one chat takes the place of an older one for the same tool and variable. */
export const replacesConnect = (
  newer: ApiKeyRequest | undefined,
  older: ApiKeyRequest | undefined,
) =>
  !!newer?.connect &&
  newer.connect.keyId === older?.connect?.keyId &&
  sameConnectionSlot(newer.connect.connection, older.connect.connection);

const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|[^ \P{Zs}]/gu;
/**
 * A file name as the owner has to read it. A card drops what cannot be seen, and the name would
 * read as another file's, so such characters are spelled out here as they are behind Details.
 */
const spelled = (name: string) =>
  name.replace(HIDDEN, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);

/**
 * The one line under the question: what runs or receives the key, and on which computer. A
 * computer that is `alone` needs no name.
 */
function subjectLine({ connection, args }: ApiKeyProposal, subject: string, alone: boolean) {
  const { kind, target, device, tool } = connection;
  if (kind === "api") return alone ? target : `${target}, from ${device}`;
  if (target.startsWith("https:"))
    return `${tool} at ${target}` + (alone ? "" : `, from ${device}`);
  const program = target.slice(target.lastIndexOf("/") + 1);
  // The question names the script only when it is the first argument.
  const script = subject !== program && args[0]?.endsWith(subject) ? ` ${spelled(subject)}` : "";
  const rest = args.length - (script ? 1 : 0);
  const more = `${rest}${script ? " more" : ""} argument${rest === 1 ? "" : "s"}`;
  return (
    `${spelled(program)}${script}${rest > 0 ? ` with ${more}` : ""}` +
    (alone ? "" : `, on ${device}`)
  );
}

/** The card that asks the owner to give a saved key to exactly this program or address. */
export function connectCard(
  key: ApiKeyMetadata,
  proposal: ApiKeyProposal,
  now: number,
  alone = false,
) {
  const subject = proposalSubject(proposal);
  const named = spelled(subject);
  const title = savedKeyProvider(key)?.title ?? spokenKeyName(key.name);
  const { kind } = proposal.connection;
  // One tool has one command per variable, so allowing this ends what stood there.
  const replaces = key.connections?.some((c) => sameConnectionSlot(c, proposal.connection));
  return {
    label:
      kind === "api"
        ? `Let this chat send your ${title} key to ${named}?`
        : kind === "mcp"
          ? `Let the MCP server ${named} use your ${title} key?`
          : `Let ${named} use your ${title} key?`,
    reason:
      subjectLine(proposal, subject, alone) +
      (replaces
        ? `. Replaces the ${kind === "api" ? "address" : "command"} you allowed before.`
        : ""),
    // Read only by apps that do not know this card and draw a paste box.
    placeholder: "Nothing to paste. Answer in Settings › Providers.",
    apiKey: {
      name: key.name,
      ...(alone ? { alone: true as const } : {}),
      connect: { keyId: key.id, ...proposal, until: now + CONNECT_REQUEST_TTL_MS },
    } satisfies ApiKeyRequest,
  };
}

/** The receipt for a card the owner allowed: "run_probe.py may use your Parallel key." */
export const allowedReceipt = (label: string) =>
  `Allowed: ${label.replace(/^Let (.+?) (use|send) (your .+)\?$/, "$1 may $2 $3.")}`;

/** What an agent does with a connection the owner allowed. `run` is set when that is a command. */
export const connectedLaunch = (
  store: Pick<ApiKeyStore["Service"], "peer" | "secretRunCommand">,
  name: string,
  connection: ApiKeyConnection,
  args: readonly string[],
) =>
  Effect.gen(function* () {
    const { kind, tool, target, device } = connection;
    const here = device === store.peer?.machine;
    if (kind === "api")
      return {
        next: `${here ? "Call" : `In a chat on ${device}, call`} prepare_api_key with {"name":"${name}"} and run its command.`,
      };
    if (kind === "mcp" || kind === "harness")
      return { next: `It gets the key when ${tool} starts next.` };
    const cli = here
      ? (yield* store.secretRunCommand).replace(/ run$/, " exec")
      : "sshcode secret exec";
    const run = `${cli} --kind ${kind} --tool ${tool} -- ${quoteCommand([target, ...args])}`;
    return { next: `${here ? "Run" : `Run on ${device}, once synced`}: ${run}`, run };
  });
