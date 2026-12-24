import { ServerConfig } from "@t3tools/contracts";
import type { ServerConfigStreamWireEvent } from "@t3tools/contracts/serverConfigWire";
import * as Hash from "effect/Hash";
import type * as SchemaAST from "effect/SchemaAST";

/**
 * A server leaves out what the app says it already has, matched by digest. The saved copy holds
 * only the parts the app that saved it knew, so after an update that digest would hide every new
 * setting for good. A saved digest therefore carries the shape of the settings its app knew, and
 * counts only for an app with the same one.
 */
export function savedDigest(digest: string): string {
  return `${configShape()}:${digest}`;
}

/** The digest to send for a saved copy, or nothing when another version of the app saved it. */
export function usableDigest(saved: string | undefined): string | undefined {
  const prefix = `${configShape()}:`;
  return saved?.startsWith(prefix) && saved.length > prefix.length
    ? saved.slice(prefix.length)
    : undefined;
}

/** Marks the provider lists that arrive, since the apps save them with their digests. */
export function withSavedCatalogDigests(
  event: ServerConfigStreamWireEvent,
): ServerConfigStreamWireEvent {
  const mark = <P extends { readonly catalogDigest?: string }>(providers: ReadonlyArray<P>) =>
    providers.map((provider) =>
      provider.catalogDigest === undefined
        ? provider
        : { ...provider, catalogDigest: savedDigest(provider.catalogDigest) },
    );
  if (event.type === "snapshot") {
    return event.config === undefined
      ? event
      : { ...event, config: { ...event.config, providers: mark(event.config.providers) } };
  }
  if (event.type !== "providerStatuses") return event;
  return { ...event, payload: { ...event.payload, providers: mark(event.payload.providers) } };
}

let shape: string | undefined;

function configShape(): string {
  return (shape ??= schemaShape(ServerConfig.ast));
}

/** Changes whenever a field, a choice or a type anywhere inside the schema does. */
export function schemaShape(root: SchemaAST.AST): string {
  const seen = new Map<SchemaAST.AST, number>();
  const parts: string[] = [];
  const visit = (ast: SchemaAST.AST): void => {
    const known = seen.get(ast);
    if (known !== undefined) {
      parts.push(`#${known}`);
      return;
    }
    seen.set(ast, seen.size);
    parts.push(ast._tag);
    switch (ast._tag) {
      case "Objects":
        for (const { name, type } of ast.propertySignatures) {
          parts.push(String(name));
          visit(type);
        }
        for (const { parameter, type } of ast.indexSignatures) {
          visit(parameter);
          visit(type);
        }
        break;
      case "Arrays":
        ast.elements.forEach(visit);
        ast.rest.forEach(visit);
        break;
      case "Union":
        ast.types.forEach(visit);
        break;
      case "Declaration":
        ast.typeParameters.forEach(visit);
        break;
      case "Literal":
        parts.push(String(ast.literal));
        break;
      case "Suspend":
        visit(ast.thunk());
        break;
    }
    parts.push(";");
    for (const link of ast.encoding ?? []) visit(link.to);
  };
  visit(root);
  return `${seen.size.toString(36)}${(Hash.string(parts.join(",")) >>> 0).toString(36)}`;
}
