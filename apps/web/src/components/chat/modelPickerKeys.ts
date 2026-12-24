import type { MacAppId, ProviderInstanceId } from "@t3tools/contracts";

const MODEL_KEY_PREFIX = "model:";
const LEGACY_SECTION_KEY_PREFIX = "legacy-models:";
const MAC_APP_KEY_PREFIX = "mac-app:";

/** The Auto row at the top of an unsent chat's list. */
export const MODEL_PICKER_AUTO_KEY = "auto-model";

const OFFER_KEY_PREFIX = "offer:";

/** A model's row in the short list Auto offers above the usual one, which can hold it too. */
export function modelPickerOfferKey(modelKey: string): string {
  return `${OFFER_KEY_PREFIX}${modelKey}`;
}

/** The model behind an offered row; any other key passes through. */
export function modelKeyOfRow(key: string): string {
  return key.startsWith(OFFER_KEY_PREFIX) ? key.slice(OFFER_KEY_PREFIX.length) : key;
}

export function modelPickerModelKey(instanceId: ProviderInstanceId, slug: string): string {
  return `${MODEL_KEY_PREFIX}${instanceId.length}:${instanceId}${slug}`;
}

export function parseModelPickerModelKey(
  key: string,
): { instanceId: ProviderInstanceId; slug: string } | null {
  if (!key.startsWith(MODEL_KEY_PREFIX)) {
    return null;
  }
  const encoded = key.slice(MODEL_KEY_PREFIX.length);
  const separatorIndex = encoded.indexOf(":");
  if (separatorIndex === -1) {
    return null;
  }

  const instanceIdLengthText = encoded.slice(0, separatorIndex);
  if (!/^\d+$/.test(instanceIdLengthText)) {
    return null;
  }

  const instanceIdLength = Number(instanceIdLengthText);
  const value = encoded.slice(separatorIndex + 1);
  if (!Number.isSafeInteger(instanceIdLength) || instanceIdLength > value.length) {
    return null;
  }

  return {
    instanceId: value.slice(0, instanceIdLength) as ProviderInstanceId,
    slug: value.slice(instanceIdLength),
  };
}

/** The "Legacy models" row of one maker's list. */
export function modelPickerLegacySectionKey(makerId: string): string {
  return `${LEGACY_SECTION_KEY_PREFIX}${makerId}`;
}

export function parseModelPickerLegacySectionKey(key: string): string | null {
  return key.startsWith(LEGACY_SECTION_KEY_PREFIX)
    ? key.slice(LEGACY_SECTION_KEY_PREFIX.length)
    : null;
}

/** A Mac app listed among a maker's models (Skydive under OpenAI): picking it opens the app. */
export function modelPickerMacAppKey(app: MacAppId): string {
  return `${MAC_APP_KEY_PREFIX}${app}`;
}

export function parseModelPickerMacAppKey(key: string): MacAppId | null {
  return key === modelPickerMacAppKey("skydive") ? "skydive" : null;
}
