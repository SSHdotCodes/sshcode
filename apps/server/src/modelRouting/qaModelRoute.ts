import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

import type { ModelRoutingHookShape } from "./ModelRoutingHook.ts";

/** What Auto picks in a QA sandbox: not the model its chats start on, so a pick shows. */
const QA_ROUTED_MODEL = "qa-large";
/** What it picks for a prompt with "qa:light", so the next plain request outgrows it. */
const QA_LIGHT_MODEL = "qa-fast";

/**
 * A QA sandbox has no router files, and a router could not rank its fake models. There every task
 * routes to one fixture model, except a prompt with "qa:light", which gets a light one, and one
 * with "qa:no-route", which finds none. Outside a sandbox this returns the hook as it is.
 */
export const withQaModelRoute = (hook: ModelRoutingHookShape) =>
  Config.all([Config.String("T3CODE_QA_SANDBOX"), Config.String("T3CODE_QA_FIXTURE")]).pipe(
    Effect.map(([, fixture]): ModelRoutingHookShape =>
      fixture === "1"
        ? {
            ...hook,
            enabled: true,
            available: Effect.succeed(true),
            suggest: ({ prompt, providers }) => {
              const light = prompt.includes("qa:light");
              const routes = prompt.includes("qa:no-route")
                ? []
                : providers
                    .flatMap(({ instanceId, models }) =>
                      models.map(({ slug }) => ({ instanceId, model: slug })),
                    )
                    .filter(({ model }) => model.startsWith("qa-"));
              const pick = routes.find(
                ({ model }) => model === (light ? QA_LIGHT_MODEL : QA_ROUTED_MODEL),
              );
              return Effect.succeed(
                pick === undefined
                  ? null
                  : {
                      routerPick: pick.model,
                      routes: [pick],
                      why: {
                        work: light ? "quick questions" : "design work",
                        because: light ? "room" : "preference",
                        light,
                        runnerUps: [
                          ...new Map(routes.map((route) => [route.model, route])).values(),
                        ]
                          .filter(({ model }) => model !== pick.model)
                          .slice(0, 3),
                      },
                      domain: light ? "quick_qa" : "ui_design",
                      latencyMs: 0,
                    },
              );
            },
          }
        : hook,
    ),
    Effect.orElseSucceed(() => hook),
  );
