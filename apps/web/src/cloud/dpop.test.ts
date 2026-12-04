import { verifyDpopProof } from "@t3tools/shared/dpop";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { decodeJwt } from "jose";
import { vi } from "vite-plus/test";

import { createBrowserDpopProof, generateBrowserDpopKey } from "./dpop";
import * as Dpop from "./dpop";

describe("browser DPoP proofs", () => {
  it.effect("signs relay resource proofs with an access-token hash", () =>
    Effect.gen(function* () {
      vi.stubGlobal("indexedDB", undefined);
      const proofKey = yield* generateBrowserDpopKey;
      const proof = yield* createBrowserDpopProof({
        method: "POST",
        url: "https://relay.example.test/v1/environments/env-1/connect?ignored=true",
        accessToken: "relay-access-token",
        proofKey,
      }).pipe(Effect.provide(Dpop.layer));
      const issuedAt = decodeJwt(proof.proof).iat;
      expect(issuedAt).toBeTypeOf("number");

      expect(
        verifyDpopProof({
          proof: proof.proof,
          method: "POST",
          url: "https://relay.example.test/v1/environments/env-1/connect",
          expectedThumbprint: proof.thumbprint,
          expectedAccessToken: "relay-access-token",
          nowEpochSeconds: issuedAt!,
        }),
      ).toMatchObject({ ok: true });
    }),
  );

  it.effect("names the end-to-end handshake a login's proof is made for", () =>
    Effect.gen(function* () {
      // Bug covered: a signer that drops the handshake, which leaves this browser unable to
      // carry its login inside an encrypted socket (the server refuses a proof that names none).
      vi.stubGlobal("indexedDB", undefined);
      const proofKey = yield* generateBrowserDpopKey;
      const url = "https://tunnel.example.test/api/e2e/ws";
      const proof = yield* createBrowserDpopProof({
        method: "GET",
        url,
        accessToken: "socket-ticket",
        handshake: "transcript-a",
        proofKey,
      }).pipe(Effect.provide(Dpop.layer));
      const check = (expectedHandshake?: string) =>
        verifyDpopProof({
          proof: proof.proof,
          method: "GET",
          url,
          expectedThumbprint: proof.thumbprint,
          expectedAccessToken: "socket-ticket",
          nowEpochSeconds: decodeJwt(proof.proof).iat!,
          ...(expectedHandshake === undefined ? {} : { expectedHandshake }),
        }).ok;
      expect(check("transcript-a")).toBe(true);
      expect(check("transcript-b")).toBe(false);
      expect(check()).toBe(false);
    }),
  );

  it.effect("signs the user's choice to connect without encryption into a socket's proof", () =>
    Effect.gen(function* () {
      // Bug covered: a signer that drops the choice. The server then refuses the unencrypted
      // socket the user asked for, and the environment cannot be reached at all.
      vi.stubGlobal("indexedDB", undefined);
      const proofKey = yield* generateBrowserDpopKey;
      const url = "https://tunnel.example.test/ws";
      const chosen = (plaintextChosen?: true) =>
        createBrowserDpopProof({
          method: "GET",
          url,
          accessToken: "socket-ticket",
          ...(plaintextChosen ? { plaintextChosen } : {}),
          proofKey,
        }).pipe(
          Effect.provide(Dpop.layer),
          Effect.map((proof) => {
            const result = verifyDpopProof({
              proof: proof.proof,
              method: "GET",
              url,
              expectedThumbprint: proof.thumbprint,
              expectedAccessToken: "socket-ticket",
              nowEpochSeconds: decodeJwt(proof.proof).iat!,
            });
            return result.ok && result.plaintextChosen;
          }),
        );
      expect(yield* chosen(true)).toBe(true);
      expect(yield* chosen()).toBe(false);
    }),
  );
});
