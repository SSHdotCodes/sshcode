import * as SecureStore from "expo-secure-store";

import { createPhoneTrustStore } from "./secureStore.ts";

export function phoneTrustStore() {
  return createPhoneTrustStore(SecureStore);
}
