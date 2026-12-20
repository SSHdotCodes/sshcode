import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as AuthPairingLinks from "./AuthPairingLinks.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const layerPairingLinks = AuthPairingLinks.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.layer(NodeServices.layer)("AuthPairingLinkRepository", (it) => {
  it.effect("stores credentials as digests and rejects copied digest rows as input", () =>
    Effect.gen(function* () {
      const repo = yield* AuthPairingLinks.AuthPairingLinkRepository;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
      const expiresAt = DateTime.makeUnsafe("2026-12-16T00:05:00.000Z");
      const rawCode = "ABCD2345EFGH";

      yield* repo.create({
        id: "pair-digest-1",
        credential: rawCode,
        method: "one-time-token",
        scopes: AuthAdministrativeScopes,
        subject: "one-time-token",
        label: "Synthetic owner",
        proofKeyThumbprint: null,
        createdAt: now,
        expiresAt,
      });

      const stored = yield* sql<{ credential: string }>`
        SELECT credential FROM auth_pairing_links WHERE id = ${"pair-digest-1"}
      `;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.credential).toBe(AuthPairingLinks.pairingDigest(rawCode));
      expect(stored[0]!.credential).not.toBe(rawCode);

      // Presenting the stored digest directly must never match or consume the link.
      const lookupByDigest = yield* repo.getByCredential({ credential: stored[0]!.credential });
      expect(Option.isNone(lookupByDigest)).toBe(true);
      const consumeByDigest = yield* repo.consumeAvailable({
        credential: stored[0]!.credential,
        proofKeyThumbprint: null,
        consumedAt: now,
        now,
      });
      expect(Option.isNone(consumeByDigest)).toBe(true);

      // The original code still consumes once, and a second attempt fails.
      const first = yield* repo.consumeAvailable({
        credential: rawCode,
        proofKeyThumbprint: null,
        consumedAt: now,
        now,
      });
      expect(Option.isSome(first)).toBe(true);
      const second = yield* repo.consumeAvailable({
        credential: rawCode,
        proofKeyThumbprint: null,
        consumedAt: now,
        now,
      });
      expect(Option.isNone(second)).toBe(true);
    }).pipe(Effect.provide(layerPairingLinks)),
  );

  it.effect("enforces revocation and expiry boundaries atomically", () =>
    Effect.gen(function* () {
      const repo = yield* AuthPairingLinks.AuthPairingLinkRepository;
      const createdAt = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
      const expiresAt = DateTime.makeUnsafe("2026-12-16T00:05:00.000Z");

      yield* repo.create({
        id: "pair-revoke-1",
        credential: "REVK2345EFGH",
        method: "one-time-token",
        scopes: AuthStandardClientScopes,
        subject: "one-time-token",
        label: null,
        proofKeyThumbprint: null,
        createdAt,
        expiresAt,
      });
      yield* repo.create({
        id: "pair-expire-1",
        credential: "EXPR2345EFGH",
        method: "one-time-token",
        scopes: AuthStandardClientScopes,
        subject: "one-time-token",
        label: null,
        proofKeyThumbprint: null,
        createdAt,
        expiresAt,
      });

      expect(yield* repo.revoke({ id: "pair-revoke-1", revokedAt: createdAt })).toBe(true);
      // Revoking an already-revoked link reports false.
      expect(yield* repo.revoke({ id: "pair-revoke-1", revokedAt: createdAt })).toBe(false);
      expect(
        Option.isNone(
          yield* repo.consumeAvailable({
            credential: "REVK2345EFGH",
            proofKeyThumbprint: null,
            consumedAt: createdAt,
            now: createdAt,
          }),
        ),
      ).toBe(true);

      // Exact expiry instant (now === expiresAt) must not consume.
      expect(
        Option.isNone(
          yield* repo.consumeAvailable({
            credential: "EXPR2345EFGH",
            proofKeyThumbprint: null,
            consumedAt: expiresAt,
            now: expiresAt,
          }),
        ),
      ).toBe(true);
      expect(yield* repo.listActive({ now: expiresAt })).toEqual([]);
    }).pipe(Effect.provide(layerPairingLinks)),
  );

  it.effect(
    "never consumes unbound or mismatched cloud-connect rows while preserving proof-bound owner exchange",
    () =>
      Effect.gen(function* () {
        const repo = yield* AuthPairingLinks.AuthPairingLinkRepository;
        const createdAt = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
        const expiresAt = DateTime.makeUnsafe("2026-12-16T00:05:00.000Z");

        // Unbound and whitespace cloud-connect rows must never be consumable.
        for (const [id, credential, proofKeyThumbprint] of [
          ["cc-unbound", "UNBD2345EFGH", null],
          ["cc-blank", "BLNK2345EFGH", "   "],
        ] as const) {
          yield* repo.create({
            id,
            credential,
            method: "one-time-token",
            scopes: AuthOwnerConnectScopes,
            subject: "cloud-connect",
            label: "Synthetic relay",
            proofKeyThumbprint,
            createdAt,
            expiresAt,
          });
          for (const presented of [null, "   ", "attacker-jkt"] as const) {
            expect(
              Option.isNone(
                yield* repo.consumeAvailable({
                  credential,
                  proofKeyThumbprint: presented,
                  consumedAt: createdAt,
                  now: createdAt,
                }),
              ),
              `${id}:${String(presented)}`,
            ).toBe(true);
          }
        }

        // Proof-bound cloud-connect row rejects wrong/missing key without burning the link.
        yield* repo.create({
          id: "cc-bound",
          credential: "BOUN2345EFGH",
          method: "one-time-token",
          scopes: AuthOwnerConnectScopes,
          subject: "cloud-connect",
          label: "Owner phone",
          proofKeyThumbprint: "owner-phone-jkt",
          createdAt,
          expiresAt,
        });
        expect(
          Option.isNone(
            yield* repo.consumeAvailable({
              credential: "BOUN2345EFGH",
              proofKeyThumbprint: null,
              consumedAt: createdAt,
              now: createdAt,
            }),
          ),
        ).toBe(true);
        expect(
          Option.isNone(
            yield* repo.consumeAvailable({
              credential: "BOUN2345EFGH",
              proofKeyThumbprint: "wrong-jkt",
              consumedAt: createdAt,
              now: createdAt,
            }),
          ),
        ).toBe(true);

        const consumed = yield* repo.consumeAvailable({
          credential: "BOUN2345EFGH",
          proofKeyThumbprint: "owner-phone-jkt",
          consumedAt: createdAt,
          now: createdAt,
        });
        expect(Option.isSome(consumed)).toBe(true);
        // Revoking a consumed link returns false.
        expect(yield* repo.revoke({ id: "cc-bound", revokedAt: createdAt })).toBe(false);
      }).pipe(Effect.provide(layerPairingLinks)),
  );
});
