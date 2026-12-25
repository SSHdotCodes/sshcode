import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

let tickets = 0;
vi.mock("@t3tools/client-runtime/state/deviceHubAccess", () => ({
  resolveDeviceHubAccess: () =>
    Effect.sync(() => ({ httpBase: "", wsBase: "", query: { wsTicket: `${++tickets}` } })),
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: Atom.runtime(Layer.empty) }));
vi.mock("./session", () => ({
  environmentSession: { preparedConnectionValueAtom: () => Atom.make(Option.some({})) },
}));

import { mintPreviewStreamAccess, readPreviewStreamAccess } from "./previewStream";

it("mints access for a file without renewing the access the stream runs on", async () => {
  const environmentId = EnvironmentId.make("tower");
  const stream = await readPreviewStreamAccess(environmentId, false);
  expect(stream?.query).toEqual({ wsTicket: "1" });
  expect((await mintPreviewStreamAccess(environmentId)).query).toEqual({ wsTicket: "2" });
  expect((await mintPreviewStreamAccess(environmentId)).query).toEqual({ wsTicket: "3" });
  expect(await readPreviewStreamAccess(environmentId, false)).toBe(stream);
});
