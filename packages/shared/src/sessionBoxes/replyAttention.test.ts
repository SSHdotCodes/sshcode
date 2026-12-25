import { expect, it } from "vite-plus/test";

import { sessionBoxAttentionModels } from "./attention.ts";

it("leaves the reply model out of what the phone loads", async () => {
  await import("./index.ts");
  expect(sessionBoxAttentionModels.reply).toBeNull();
  await import("./replyAttention.ts");
  expect(sessionBoxAttentionModels.reply).not.toBeNull();
});
