import * as Layer from "effect/Layer";

import * as MergeTaskMcpService from "./MergeTaskMcpService.ts";

/** Unrelated toolkit tests register merge_task but never invoke it. */
export const layerStub = Layer.mock(MergeTaskMcpService.MergeTaskMcpService)({});
