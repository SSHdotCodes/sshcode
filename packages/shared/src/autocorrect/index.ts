export { parseAutocorrectDictionary, prepareAutocorrectDictionary } from "./dictionary.ts";
export { createAutocorrectEngine, DEFAULT_AUTOCORRECT_THRESHOLDS } from "./engine.ts";
export {
  AUTOCORRECT_HOST_PAGE_MARKER,
  AUTOCORRECT_HOST_PAGE_PATH,
  type AutocorrectHostEvent,
  type AutocorrectHostRequest,
} from "./hostProtocol.ts";
export { getAdjacentKeys, keyboardEditCost } from "./keyboard.ts";
export { classifyWordCase, isProtectedContext, PROTECTED_CONTRACTIONS } from "./protected.ts";
export { DEV_TECH_SUPPLEMENT_WORDS, SCOWL_US_ENGLISH_SET } from "./supplement.ts";
export type {
  AutocorrectBackendStatus,
  AutocorrectEngine,
  AutocorrectEngineOptions,
  AutocorrectFix,
  AutocorrectRequest,
  AutocorrectScorer,
  AutocorrectThresholds,
} from "./types.ts";
