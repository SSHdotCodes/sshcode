import { RuntimeRequestId, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { notificationRequest } from "./useThreadNativeNotification";

it("names a command to approve without the password in it", () => {
  const requestId = RuntimeRequestId.make("approve-command");
  const projection = {
    runtimeRequests: [
      {
        id: requestId,
        kind: "command",
        status: "pending",
        responseCapability: { type: "live" },
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      },
    ],
    turnItems: [
      {
        type: "approval_request",
        requestId,
        prompt: "docker login -u me -p madeUp0123456789 registry",
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  expect(notificationRequest(projection, requestId)?.body).toBe(
    "docker login -u me -p [REDACTED] registry",
  );
});
