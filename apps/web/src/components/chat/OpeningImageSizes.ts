import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { createContext } from "react";

/** Scoped to one transcript. The asset's current size takes over as soon as it arrives. */
export const OpeningImageSizes =
  createContext<OrchestrationV2ThreadProjection["openingImages"]>(undefined);
