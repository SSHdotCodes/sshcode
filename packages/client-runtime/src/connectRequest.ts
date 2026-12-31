import {
  type ApiKeyConnection,
  type ApiKeyMetadata,
  defaultApiKeyOrigin,
  isModalPart,
  projectProviders,
  proposalSubject,
} from "@t3tools/contracts";
import { privacyLabel } from "./privacy.ts";

// Only exact catalogue entries are public. A prefix on a variable or an extra path on
// an otherwise familiar address may identify the person or their project.
const publicVariables = new Set([
  ...projectProviders.map((p) => p.provider),
  "PATH",
  "HOME",
  "SHELL",
  "LANG",
  "USER",
  "TERM",
  "NODE_ENV",
  "OPENAI_BASE_URL",
  "ANTHROPIC_BASE_URL",
]);
const publicSites = new Set(projectProviders.flatMap((p) => [p.origin, new URL(p.origin).origin]));
const publicProviders = new Set([
  "No provider",
  "ModelScope",
  "Step Code",
  ...projectProviders.map((p) => p.title),
]);

export function keyNameLabel(hidden: boolean, name: string, id = name) {
  return !hidden ||
    publicProviders.has(name) ||
    publicVariables.has(name) ||
    isModalPart(name) ||
    defaultApiKeyOrigin(name)
    ? name
    : privacyLabel(true, "Key", id, name);
}
export function keyProviderLabel(hidden: boolean, title: string) {
  return publicProviders.has(title) ? title : privacyLabel(hidden, "Account", title, title);
}
export function keySiteLabel(hidden: boolean, site: string) {
  return !hidden || publicSites.has(site) || publicSites.has(site.replace(/\/(?:v1\/?)?$/, ""))
    ? site
    : privacyLabel(true, "Site", site, site);
}

/** Display only. The decision, comparison and command always use the original connection. */
export function connectionNames(c: ApiKeyConnection, hidden: boolean) {
  return {
    device: privacyLabel(hidden, "Computer", c.device, c.device),
    tool: c.tool === "api" ? c.tool : privacyLabel(hidden, "Tool", c.tool, c.tool),
    variable: keyNameLabel(hidden, c.variable),
    target: /^https:/i.test(c.target)
      ? keySiteLabel(hidden, c.target)
      : privacyLabel(hidden, "File", c.target, c.target),
  };
}

type Proposal = NonNullable<ApiKeyMetadata["proposals"]>[number];

const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|[^ \P{Zs}]/gu;
/** A value as the owner has to see it before allowing it: nothing in it is invisible. */
const shown = (text: string) =>
  text.replace(HIDDEN, (character) =>
    character === "\n" ? "\\n" : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );

/** The command as a shell takes it, with hidden characters spelled out. */
export const shownCommand = (command: readonly string[]) =>
  command
    .map((part) => {
      if (/^[\w@%+=:,./-]+$/.test(part)) return part;
      const quoted = `'${part.replaceAll("'", "'\\''")}'`;
      const visible = shown(quoted);
      return visible === quoted ? quoted : "$" + visible;
    })
    .join(" ");

/** Everything an open request fixes, for a "Details" fold: the whole command and every option. */
export function connectDetails(
  { connection: c, args, publicOptions }: Proposal,
  keyName: string,
  recipient: string,
  hidden = false,
): readonly {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  /** To be read letter by letter. */
  readonly code?: boolean;
}[] {
  const code = true;
  const { target, variable } = connectionNames(c, hidden);
  return [
    { id: "gets", label: "Gets the key", detail: shown(recipient) },
    c.target.startsWith("https:")
      ? { id: "address", label: "Address", detail: shown(target), code }
      : {
          id: "command",
          label: "Command",
          detail: hidden
            ? [target, ...args.map((arg) => privacyLabel(true, "Tag", arg, arg))].join(" ")
            : shownCommand([c.target, ...args]),
          code,
        },
    ...(c.kind === "api" || c.variable === keyName
      ? []
      : [{ id: "variable", label: "Variable", detail: variable, code }]),
    ...(c.baseVariable
      ? [
          {
            id: "base",
            label: "Address variable",
            detail: keyNameLabel(hidden, c.baseVariable),
            code,
          },
        ]
      : []),
    ...(publicOptions ?? []).map(({ name, value }, index) => ({
      id: `option-${index}`,
      label: keyNameLabel(hidden, name),
      detail: value ? privacyLabel(hidden, "Tag", value, shown(value)) : "(empty)",
      code,
    })),
    ...(c.fileTemplate
      ? [
          {
            id: "file",
            label: "Config file",
            detail: privacyLabel(hidden, "File", c.fileTemplate, shown(c.fileTemplate)),
            code,
          },
        ]
      : []),
  ];
}

/** What Settings adds to a request whose Allow also lets the chat that asks get the key itself. */
export const proposalChatNote = ({ forChat }: Pick<Proposal, "forChat">) =>
  forChat ? " Commands in the chat that asks can also get the key itself." : "";

/** A key connection waiting for approval. Omit the computer if there is only one. */
export function proposalLine(proposal: Proposal, alone = false, hidden = false) {
  const { kind, target } = proposal.connection;
  const { device, target: address } = connectionNames(proposal.connection, hidden);
  const raw = shown(proposalSubject(proposal));
  const subject =
    kind === "api" ? (address === target ? raw : address) : privacyLabel(hidden, "Tool", raw, raw);
  const where = alone ? "" : ` on ${device}`;
  return kind === "api"
    ? `A chat${where} wants to send this key to ${subject}`
    : `${subject}${where} wants this key`;
}
