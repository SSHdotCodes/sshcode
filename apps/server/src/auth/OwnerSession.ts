import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export class OwnerSession extends Context.Service<
  OwnerSession,
  { readonly source: "desktop-bootstrap" | "control" }
>()("t3/auth/OwnerSession") {}

/** Read at handler entry. A forked fiber can retain the request's context. */
export const current = Effect.serviceOption(OwnerSession);

export const withAuthenticatedSession =
  (session: { readonly desktopBootstrap?: true }, transport: "plaintext" | "e2e" | "channel") =>
  <A, E, R>(handler: Effect.Effect<A, E, R>) =>
    Effect.updateContext(
      handler,
      (context: Context.Context<R>) =>
        // OwnerSession is an optional capability. Keep the handler's service requirements intact.
        Context.addOrOmit(
          context,
          OwnerSession,
          transport === "plaintext" && session.desktopBootstrap === true
            ? Option.some({ source: "desktop-bootstrap" })
            : Option.none(),
        ) as Context.Context<R>,
    );
