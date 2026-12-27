import { createMemoryHistory } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { getRouter } from "../router";

it.each([
  ["/settings/usage", "/settings/$"],
  ["/settings/general", "/settings/general"],
  ["/some-computer/some-chat", "/_chat/$environmentId/$threadId"],
])("%s opens %s", (address, route) => {
  const router = getRouter(createMemoryHistory({ initialEntries: [address] }));
  expect(router.matchRoutes(address).at(-1)?.routeId).toBe(route);
});
