import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  EnvironmentAuthInvalidError,
  EnvironmentId,
} from "@t3tools/contracts";
import { NO_SCOPE_ANSWER_MESSAGE } from "@t3tools/client-runtime/state/session";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry, AppAtomRegistryProvider } from "../rpc/atomRegistry";
import {
  CANNOT_CHANGE_CHATS_MESSAGE,
  readOperateRefusal,
  useEnvironmentScopesPending,
} from "./session";

type Lookup = AsyncResult.AsyncResult<AuthSessionState, unknown>;
const fake = vi.hoisted(() => ({ atom: undefined as unknown }));
vi.mock("@t3tools/client-runtime/state/session", async (load) => ({
  ...(await load<typeof import("@t3tools/client-runtime/state/session")>()),
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => fake.atom }),
}));

const env = EnvironmentId.make("a-computer");
const answer = (scopes: NonNullable<AuthSessionState["scopes"]>): Lookup =>
  AsyncResult.success({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes,
    permissions: scopes,
  });
const failed = (error: unknown): Lookup => AsyncResult.failure(Cause.fail(error));

let lookup: Atom.Writable<Lookup>;
let pending: boolean | undefined;
function Probe() {
  pending = useEnvironmentScopesPending(env);
  return null;
}
let renderer: ReactTestRenderer;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  lookup = Atom.keepAlive(Atom.make<Lookup>(AsyncResult.initial()));
  fake.atom = lookup;
  await act(() => {
    renderer = create(
      <AppAtomRegistryProvider>
        <Probe />
      </AppAtomRegistryProvider>,
    );
  });
});
afterEach(async () => {
  await act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

it("takes only the computer's own no for a refusal, not a question that got no answer", async () => {
  const seen = async (result: Lookup) => {
    await act(() => appAtomRegistry.set(lookup, result));
    return [pending, readOperateRefusal(env)];
  };
  expect(await seen(AsyncResult.initial())).toEqual([true, NO_SCOPE_ANSWER_MESSAGE]);
  expect(await seen(failed(new Error("no network")))).toEqual([true, NO_SCOPE_ANSWER_MESSAGE]);
  expect(await seen(answer([AuthOrchestrationReadScope]))).toEqual([
    false,
    CANNOT_CHANGE_CHATS_MESSAGE,
  ]);
  expect(
    await seen(
      failed(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "missing_credential",
          traceId: "trace",
        }),
      ),
    ),
  ).toEqual([false, CANNOT_CHANGE_CHATS_MESSAGE]);
  await act(() => appAtomRegistry.set(lookup, answer([AuthOrchestrationOperateScope])));
  expect(pending).toBe(false);
});
