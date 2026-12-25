import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";

import { environmentCatalog } from "../connection/catalog";
import { primarySignInEnded } from "../environments/primary";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

const defaultReload = () => window.location.reload();

/**
 * Shows the pairing page once the server says this browser's sign-in ended. To the connection it
 * looks like a server that is away, which it would try to reach for ever. Reloads onto `/pair`
 * so the authenticated connection runtime stops dialing `/ws` with an expired cookie.
 */
export function EndedSignInCoordinator({
  reload = defaultReload,
}: {
  readonly reload?: () => void;
}) {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  return environmentId === null ? null : (
    <SignInCheck environmentId={environmentId} reload={reload} />
  );
}

function SignInCheck({
  environmentId,
  reload,
}: {
  readonly environmentId: EnvironmentId;
  readonly reload: () => void;
}) {
  const router = useRouter();
  // Each failed try is a new failure, so each is one question.
  const failure = useAtomValue(
    environmentCatalog.stateAtom(environmentId),
    (result) => Option.getOrNull(AsyncResult.value(result))?.lastFailure ?? null,
  );
  useEffect(() => {
    if (failure === null) return;
    void primarySignInEnded().then(
      (ended) => {
        if (!ended) return;
        router.history.replace("/pair");
        router.history.flush();
        reload();
      },
      // No answer either: the server is away, and the connection keeps trying.
      () => undefined,
    );
  }, [failure, reload, router]);
  return null;
}
