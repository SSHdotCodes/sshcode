// @effect-diagnostics nodeBuiltinImport:off -- The Python launcher uses the same SHA-256 over length-prefixed UTF-8.
import * as NodeCrypto from "node:crypto";
import type { ApiKeyConnection, ApiKeyPublicOptions } from "@t3tools/contracts";
import { publicMcpValue, publicMcpVariable } from "./BoundCommand.ts";
import { planCommand, validateConnection, validEndpoint } from "./ApiKeyLedger.ts";

const ALLOWED_DEVICES = new Set<string>(["Mac", "Remote"]);

export function argumentDigest(args: readonly string[]) {
  const hash = NodeCrypto.createHash("sha256");
  for (const arg of args) hash.update(String(Buffer.byteLength(arg)) + ":").update(arg);
  return hash.digest("hex");
}

// The request includes only public options the owner can examine. No values go into
// the index, and editing the tool's settings after approval invalidates the binding.
function pinnedOptions(
  proposal: Pick<ApiKeyConnection, "kind" | "device" | "target" | "variable">,
  options: ApiKeyPublicOptions,
) {
  if (!options.length) return undefined;
  if (proposal.kind !== "mcp" || options.length > 32) return false;
  const http = validEndpoint(proposal.target);
  const names = new Set<string>();
  for (const { name, value } of options) {
    const id = name.toUpperCase().replaceAll("-", "_");
    if (
      names.has(id) ||
      id === proposal.variable ||
      value.length > 128 ||
      !publicMcpValue.test(value) ||
      (http
        ? !/^(?:accept-language|(?:[a-z][a-z0-9]*-)*(?:version|region|language|workspace|organization|tenant|project|account|team|model|features|dataset|client)(?:-id|-name)?)$/i.test(
            name,
          )
        : !publicMcpVariable.test(name))
    )
      return false;
    names.add(id);
  }
  return argumentDigest(
    options
      .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .flatMap(({ name, value }) => [name, value]),
  );
}

export function pinConnection(
  proposal: Omit<ApiKeyConnection, "argsDigest" | "optionsDigest">,
  args: readonly string[],
  options: ApiKeyPublicOptions = [],
): ApiKeyConnection | undefined {
  if (
    !ALLOWED_DEVICES.has(proposal.device) ||
    proposal.target.includes("\0") ||
    args.some((arg) => arg.includes("\0"))
  )
    return;
  const optionsDigest = pinnedOptions(proposal, options);
  if (optionsDigest === false) return;
  const bound = optionsDigest ? { ...proposal, optionsDigest } : proposal;
  if (validEndpoint(proposal.target)) return args.length ? undefined : bound;
  if (planCommand([proposal.target, ...args])) return;
  return { ...bound, argsDigest: argumentDigest(args) };
}

export function destinationMatches(
  connection: ApiKeyConnection,
  command: readonly string[],
  options: ApiKeyPublicOptions = [],
  keyName = "",
) {
  if (
    !ALLOWED_DEVICES.has(connection.device) ||
    !validateConnection(connection, keyName) ||
    connection.kind === "harness" ||
    connection.kind === "api" ||
    command.some((arg) => arg.includes("\0"))
  )
    return false;
  if (connection.optionsDigest !== pinnedOptions(connection, options)) return false;
  if (command[0] === "@sshcode-streamable-http")
    return (
      connection.kind === "mcp" &&
      validEndpoint(connection.target) &&
      command.length === 2 &&
      command[1] === connection.target
    );
  return (
    connection.target === command[0] &&
    !planCommand(command) &&
    connection.argsDigest === argumentDigest(command.slice(1))
  );
}
