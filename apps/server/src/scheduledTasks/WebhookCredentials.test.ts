import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeWebhookCredentials } from "./WebhookCredentials.ts";

it.effect("stores only sealed data, binds both references and skips repeat reads", () =>
  Effect.gen(function* () {
    const files = new Map<string, Uint8Array>();
    let reads = 0;
    const vault = ServerSecretStore.ServerSecretStore.of({
      getOrCreateRandom: () => Effect.succeed(Buffer.alloc(32, 42)),
      get: (name) =>
        Effect.sync(() => {
          reads++;
          return Option.fromNullishOr(files.get(name));
        }),
      set: (name, bytes) =>
        Effect.sync(() => {
          files.set(name, bytes);
        }),
      create: () => Effect.die("unused"),
      remove: () => Effect.die("unused"),
    });
    const hooks = makeWebhookCredentials(vault);
    const token = "fixture-bearer-token";
    const secret = "fixture-signing-secret";
    const row = {
      task_id: "one",
      webhook_token: yield* hooks.protect("one", "token", token),
      webhook_secret: yield* hooks.protect("one", "signature", secret),
    };
    for (const bytes of files.values()) {
      assert.isFalse(Buffer.from(bytes).includes(token));
      assert.isFalse(Buffer.from(bytes).includes(secret));
    }
    const read = hooks.read([row]);
    assert.equal((yield* read)[0]?.webhook_token, token);
    assert.equal((yield* read)[0]?.webhook_secret, secret);
    assert.equal(reads, 2);
    yield* hooks.read([{ ...row, task_id: "two" }]).pipe(Effect.flip);
    yield* hooks.read([{ ...row, webhook_secret: row.webhook_token }]).pipe(Effect.flip);
    const rotated = yield* hooks.protect("one", "token", "rotation");
    assert.equal(
      (yield* hooks.read([{ ...row, webhook_token: rotated }]))[0]?.webhook_token,
      "rotation",
    );
    for (const bytes of files.values()) bytes.fill(0);
    yield* makeWebhookCredentials(vault).read([row]).pipe(Effect.flip);
  }),
);
