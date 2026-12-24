import type { ApiKeyMetadata, ApiKeyDevice } from "@t3tools/contracts";

import { keyDestination } from "@t3tools/contracts";

type KeyName = string | Pick<ApiKeyMetadata, "name" | "provider">;

/** A recorded provider counts like a standard name: only its origin, unless the
 * owner approved a proxy. A record that contradicts the name allows nothing. */
export function allowsKeyOrigin(key: KeyName, target: string) {
  const item: Exclude<KeyName, string> = typeof key === "string" ? { name: key } : key;
  const origin = keyDestination(item);
  if (item.name === "GEMINI_API_KEY_AUTO" || (item.provider !== undefined && !origin)) return false;
  return !origin || URL.parse(target)?.origin === new URL(origin).origin;
}

/** The name of Auto's own key never selects a destination. Project requests use the
 * owner's explicit Google choice via projectTarget. Auto remains separate. */
export function apiKeyProvider(
  item: Pick<ApiKeyMetadata, "name" | "provider" | "connections">,
  device?: ApiKeyDevice,
): string | undefined {
  if (item.name === "GEMINI_API_KEY_AUTO") return;
  const destination = keyDestination(item);
  if (item.provider !== undefined && !destination) return;
  const approved = item.connections?.find((c) => c.kind === "api" && c.device === device);
  if (approved && (allowsKeyOrigin(item, approved.target) || approved.providerProxy === true))
    return approved.target;
  return destination;
}
