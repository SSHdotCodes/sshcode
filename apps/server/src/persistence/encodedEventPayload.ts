/**
 * The JSON the event log just stored for an event's payload, so the projection that stores the
 * same payload next does not encode it a second time. Both use the same contract codec.
 *
 * Keyed by the payload object and handed out once: appending always encodes anew, so what is
 * taken belongs to the append right before it, and a payload kept in memory does not keep its
 * text. A payload that never went through the log (a rebuild, a test) has none.
 */
const encoded = new WeakMap<object, string>();

export const rememberEncodedPayload = (payload: object, json: string) => {
  encoded.set(payload, json);
};

/** Includes image bytes that the log and projection both have to copy. */
export const encodedPayloadLength = (payload: object) => encoded.get(payload)?.length ?? 0;

export const takeEncodedPayload = (payload: object): string | undefined => {
  const json = encoded.get(payload);
  if (json !== undefined) encoded.delete(payload);
  return json;
};
