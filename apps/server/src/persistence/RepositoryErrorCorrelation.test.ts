import { AuthSessionId, ThreadId, type AuthEnvironmentScope } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as AuthPairingLinks from "./AuthPairingLinks.ts";
import * as AuthSessions from "./AuthSessions.ts";
import * as PersistenceErrors from "./Errors.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import * as ProviderSessionRuntime from "./ProviderSessionRuntime.ts";

const issuedAt = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const expiresAt = DateTime.makeUnsafe("2027-06-20T00:00:00.000Z");
const now = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");
const scopes: ReadonlyArray<AuthEnvironmentScope> = ["access:read"];

const layerAuthSession = AuthSessions.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const layerAuthPairingLink = AuthPairingLinks.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerProviderSessionRuntime = ProviderSessionRuntime.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

describe("pairing credential storage", () => {
  it.effect(
    "migrates old grants and never accepts a database digest, a different proof or a replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const links = yield* AuthPairingLinks.AuthPairingLinkRepository;
        const input = {
          method: "one-time-token" as const,
          scopes,
          subject: "one-time-token",
          label: null,
          proofKeyThumbprint: "intended-device",
          createdAt: issuedAt,
          expiresAt,
        };
        yield* links.create({ ...input, id: "new", credential: "new-fixture" });
        const created = yield* sql<{
          credential: string;
        }>`SELECT credential FROM auth_pairing_links WHERE id='new'`;
        assert.notEqual(created[0]!.credential, "new-fixture");
        yield* sql`INSERT INTO auth_pairing_links
        (id,credential,method,scopes,subject,label,proof_key_thumbprint,created_at,expires_at,consumed_at,revoked_at)
        SELECT 'old','old-fixture',method,scopes,subject,label,proof_key_thumbprint,created_at,expires_at,consumed_at,revoked_at
        FROM auth_pairing_links WHERE id='new'`;
        yield* AuthPairingLinks.make;
        const reopened = yield* AuthPairingLinks.make;
        const rows = yield* sql<{
          id: string;
          credential: string;
        }>`SELECT id,credential FROM auth_pairing_links`;
        assert.lengthOf(rows, 2);
        for (const row of rows) {
          const plain = row.id + "-fixture";
          assert.notInclude(row.credential, plain);
          const consume = (credential: string, proofKeyThumbprint = "intended-device") =>
            reopened.consumeAvailable({ credential, proofKeyThumbprint, now, consumedAt: now });
          assert.equal((yield* consume(row.credential))._tag, "None");
          assert.equal((yield* consume(plain, "different-device"))._tag, "None");
          assert.equal((yield* consume(plain))._tag, "Some");
          assert.equal((yield* consume(plain))._tag, "None");
        }
      }).pipe(Effect.provide(layerAuthPairingLink)),
  );
});

describe("persistence error correlation", () => {
  it.effect("correlates auth session SQL and row-decode failures without sensitive fields", () =>
    Effect.gen(function* () {
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const sql = yield* SqlClient.SqlClient;
      const sessionId = AuthSessionId.make("session-correlation");
      const currentSessionId = AuthSessionId.make("current-session-correlation");
      const subject = "session-subject-secret-sentinel";

      yield* sessions.create({
        sessionId,
        subject,
        scopes,
        method: "browser-session-cookie",
        client: {
          label: null,
          ipAddress: null,
          userAgent: null,
          deviceType: "desktop",
          os: null,
          browser: null,
        },
        issuedAt,
        expiresAt,
      });
      yield* sql`
        UPDATE auth_sessions
        SET subject = CAST(${"session-subject-secret-sentinel"} AS BLOB)
        WHERE session_id = ${sessionId}
      `;

      const decodeError = yield* Effect.flip(sessions.listActive({ now }));
      assert.instanceOf(decodeError, PersistenceErrors.PersistenceDecodeError);
      assert.deepStrictEqual(decodeError.correlation, { sessionId });
      assert.equal(
        decodeError.message,
        `Decode error in AuthSessionRepository.listActive:decodeRows: ${decodeError.issue}`,
      );
      assert.notInclude(decodeError.issue, subject);
      assert.notInclude(decodeError.message, subject);

      yield* sql`DROP TABLE auth_sessions`;
      const createError = yield* Effect.flip(
        sessions.create({
          sessionId,
          subject,
          scopes,
          method: "browser-session-cookie",
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "desktop",
            os: null,
            browser: null,
          },
          issuedAt,
          expiresAt,
        }),
      );
      assert.instanceOf(createError, PersistenceErrors.PersistenceSqlError);
      assert.deepStrictEqual(createError.correlation, { sessionId });
      assert.equal(createError.message, "SQL error in AuthSessionRepository.create:query");
      assert.notInclude(createError.message, subject);
      assert.notInclude(createError.message, DateTime.formatIso(issuedAt));

      const revokeOtherError = yield* Effect.flip(
        sessions.revokeAllExcept({ currentSessionId, revokedAt: now }),
      );
      assert.instanceOf(revokeOtherError, PersistenceErrors.PersistenceSqlError);
      assert.deepStrictEqual(revokeOtherError.correlation, { currentSessionId });
      assert.equal(
        revokeOtherError.message,
        "SQL error in AuthSessionRepository.revokeAllExcept:query",
      );
      assert.notInclude(revokeOtherError.message, DateTime.formatIso(now));
    }).pipe(Effect.provide(layerAuthSession)),
  );

  it.effect("a sign-in or pairing link of a newer build is listed and costs no other", () =>
    Effect.gen(function* () {
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const links = yield* AuthPairingLinks.AuthPairingLinkRepository;
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["phone", "newer-build"]) {
        yield* sessions.create({
          sessionId: AuthSessionId.make(id),
          subject: id,
          scopes,
          method: "browser-session-cookie",
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "mobile",
            os: null,
            browser: null,
          },
          issuedAt,
          expiresAt,
        });
        yield* links.create({
          id,
          credential: `${id}-credential`,
          method: "one-time-token",
          scopes,
          subject: id,
          label: null,
          proofKeyThumbprint: null,
          createdAt: issuedAt,
          expiresAt,
        });
      }
      const newer = JSON.stringify([...scopes, "a-scope-of-a-newer-build"]);
      yield* sql`
        UPDATE auth_sessions SET scopes = ${newer}, client_device_type = 'glasses'
        WHERE session_id = 'newer-build'
      `;
      yield* sql`UPDATE auth_pairing_links SET scopes = ${newer} WHERE id = 'newer-build'`;

      const listed = yield* sessions.listActive({ now });
      assert.sameDeepMembers(
        listed.map((session) => [session.sessionId, session.scopes, session.client.deviceType]),
        [
          ["phone", scopes, "mobile"],
          ["newer-build", scopes, "unknown"],
        ],
      );
      const listedLinks = yield* links.listActive({ now });
      assert.sameDeepMembers(
        listedLinks.map((link) => [link.id, link.scopes]),
        [
          ["phone", scopes],
          ["newer-build", scopes],
        ],
      );
      // Being listed gives it nothing: to sign in with, it stays unreadable.
      const sessionId = AuthSessionId.make("newer-build");
      yield* Effect.flip(sessions.getById({ sessionId }));
      yield* Effect.flip(links.getByCredential({ credential: "newer-build-credential" }));
      assert.isTrue(yield* sessions.revoke({ sessionId, revokedAt: now }));
    }).pipe(Effect.provide(Layer.merge(layerAuthSession, layerAuthPairingLink))),
  );

  it.effect("a sign-in or pairing link with damaged fields is listed and costs no other", () =>
    Effect.gen(function* () {
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const links = yield* AuthPairingLinks.AuthPairingLinkRepository;
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["phone", "method", "start", "end", "scopes"]) {
        yield* sessions.create({
          sessionId: AuthSessionId.make(id),
          subject: id,
          scopes,
          method: "browser-session-cookie",
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "mobile",
            os: null,
            browser: null,
          },
          issuedAt,
          expiresAt,
        });
        yield* links.create({
          id,
          credential: `${id}-credential`,
          method: "one-time-token",
          scopes,
          subject: id,
          label: null,
          proofKeyThumbprint: null,
          createdAt: issuedAt,
          expiresAt,
        });
      }
      yield* sql`UPDATE auth_sessions SET method = 'passkey' WHERE session_id = 'method'`;
      yield* sql`UPDATE auth_sessions SET issued_at = '20', last_connected_at = 'soon' WHERE session_id = 'start'`;
      yield* sql`UPDATE auth_sessions SET expires_at = '2x' WHERE session_id = 'end'`;
      yield* sql`UPDATE auth_sessions SET scopes = '["access:re' WHERE session_id = 'scopes'`;
      yield* sql`UPDATE auth_pairing_links SET method = 'passkey' WHERE id = 'method'`;
      yield* sql`UPDATE auth_pairing_links SET created_at = '20' WHERE id = 'start'`;
      yield* sql`UPDATE auth_pairing_links SET expires_at = '2x' WHERE id = 'end'`;
      yield* sql`UPDATE auth_pairing_links SET scopes = '["access:re' WHERE id = 'scopes'`;

      const listed = yield* sessions.listActive({ now });
      const listedLinks = yield* links.listActive({ now });
      const ids = ["end", "method", "phone", "scopes", "start"];
      assert.sameMembers(
        listed.map((session) => session.sessionId as string),
        ids,
      );
      assert.sameMembers(
        listedLinks.map((link) => link.id),
        ids,
      );
      // Settings hides a link that has ended, so this one must not look like it.
      for (const item of [...listed, ...listedLinks]) {
        assert.isAbove(DateTime.toEpochMillis(item.expiresAt), DateTime.toEpochMillis(now));
      }
      for (const id of ids.filter((id) => id !== "phone")) {
        yield* Effect.flip(sessions.getById({ sessionId: AuthSessionId.make(id) }));
        yield* Effect.flip(links.getByCredential({ credential: `${id}-credential` }));
        assert.isTrue(
          yield* sessions.revoke({ sessionId: AuthSessionId.make(id), revokedAt: now }),
        );
        assert.isTrue(yield* links.revoke({ id, revokedAt: now }));
      }
    }).pipe(Effect.provide(Layer.merge(layerAuthSession, layerAuthPairingLink))),
  );

  it.effect("correlates pairing-link create and revoke failures by id only", () =>
    Effect.gen(function* () {
      const pairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;
      const sql = yield* SqlClient.SqlClient;
      const id = "pairing-link-correlation";
      const credential = "pairing-credential-secret-sentinel";
      const subject = "pairing-subject-secret-sentinel";
      const scopesPayload = "pairing-scopes-secret-sentinel";

      yield* sql`
        INSERT INTO auth_pairing_links (
          id,
          credential,
          method,
          scopes,
          subject,
          label,
          proof_key_thumbprint,
          created_at,
          expires_at,
          consumed_at,
          revoked_at
        )
        VALUES (
          ${id},
          ${AuthPairingLinks.pairingDigest(credential)},
          ${"one-time-token"},
          ${scopesPayload},
          ${subject},
          NULL,
          NULL,
          ${DateTime.formatIso(issuedAt)},
          ${DateTime.formatIso(expiresAt)},
          NULL,
          NULL
        )
      `;

      const decodeError = yield* Effect.flip(pairingLinks.getByCredential({ credential }));
      assert.instanceOf(decodeError, PersistenceErrors.PersistenceDecodeError);
      assert.deepStrictEqual(decodeError.correlation, { pairingLinkId: id });
      assert.equal(
        decodeError.message,
        `Decode error in AuthPairingLinkRepository.getByCredential:decodeRow: ${decodeError.issue}`,
      );
      assert.notInclude(decodeError.issue, credential);
      assert.notInclude(decodeError.issue, subject);
      assert.notInclude(decodeError.issue, scopesPayload);
      assert.notInclude(decodeError.message, DateTime.formatIso(issuedAt));

      yield* sql`DROP TABLE auth_pairing_links`;
      const createError = yield* Effect.flip(
        pairingLinks.create({
          id,
          credential,
          method: "one-time-token",
          scopes,
          subject,
          label: null,
          proofKeyThumbprint: null,
          createdAt: issuedAt,
          expiresAt,
        }),
      );
      assert.instanceOf(createError, PersistenceErrors.PersistenceSqlError);
      assert.deepStrictEqual(createError.correlation, { pairingLinkId: id });
      assert.notInclude(createError.message, credential);
      assert.notInclude(createError.message, subject);
      assert.notInclude(createError.message, DateTime.formatIso(issuedAt));

      const revokeError = yield* Effect.flip(pairingLinks.revoke({ id, revokedAt: now }));
      assert.instanceOf(revokeError, PersistenceErrors.PersistenceSqlError);
      assert.deepStrictEqual(revokeError.correlation, { pairingLinkId: id });
      assert.notInclude(revokeError.message, credential);
      assert.notInclude(revokeError.message, DateTime.formatIso(now));
    }).pipe(Effect.provide(layerAuthPairingLink)),
  );

  it.effect("skips undecodable provider runtime rows and correlates SQL failures by thread", () =>
    Effect.gen(function* () {
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-correlation");
      const runtimePayload = "runtime-payload-secret-sentinel";
      const lastSeenAt = "2026-06-20T00:00:00.000Z";

      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          provider_instance_id,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES (
          ${threadId},
          ${"codex"},
          NULL,
          ${"codex"},
          ${"invalid-runtime-mode"},
          ${"running"},
          ${lastSeenAt},
          NULL,
          ${`{"secret":"${runtimePayload}"}`}
        )
      `;

      const validThreadId = ThreadId.make("thread-valid");
      yield* runtimes.upsert({
        threadId: validThreadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt,
        resumeCursor: null,
        runtimePayload: null,
      });

      const listed = yield* runtimes.list();
      assert.deepStrictEqual(
        listed.map((runtime) => runtime.threadId),
        [validThreadId],
      );

      yield* sql`DROP TABLE provider_session_runtime`;
      const sqlFailure = yield* Effect.flip(
        runtimes.upsert({
          threadId,
          providerName: "codex",
          providerInstanceId: null,
          adapterKey: "codex",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt,
          resumeCursor: null,
          runtimePayload: { secret: runtimePayload },
        }),
      );
      assert.instanceOf(sqlFailure, PersistenceErrors.PersistenceSqlError);
      assert.deepStrictEqual(sqlFailure.correlation, { threadId });
      assert.equal(
        sqlFailure.message,
        "SQL error in ProviderSessionRuntimeRepository.upsert:query",
      );
      assert.notInclude(sqlFailure.message, runtimePayload);
      assert.notInclude(sqlFailure.message, lastSeenAt);
    }).pipe(Effect.provide(layerProviderSessionRuntime)),
  );
});
