import { CONNECTION_DROPPED_MESSAGE } from "@t3tools/client-runtime/errors";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const add = vi.hoisted(() => vi.fn());
vi.mock("../components/ui/toast", () => ({ toastManager: { add } }));

import { toastCommandFailure } from "./commandFailureToast";

beforeEach(() => add.mockClear());

it("shows the title with the server's reason", () => {
  toastCommandFailure(AsyncResult.failure(Cause.fail(new Error("Plan is out."))), "Could not X");
  expect(add).toHaveBeenCalledTimes(1);
  expect(add.mock.calls[0]![0]).toMatchObject({
    type: "error",
    title: "Could not X",
    description: "Plan is out.",
  });
});

it("does not claim the model change failed when the computer lost the reply", () => {
  toastCommandFailure(
    AsyncResult.failure(Cause.fail(new Error(CONNECTION_DROPPED_MESSAGE))),
    "Could not change the model",
  );
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "That may not have gone through",
      description: `${CONNECTION_DROPPED_MESSAGE} Check before trying again.`,
    }),
  );
});

it("says nothing for a success or an action its own caller cancelled", () => {
  toastCommandFailure(AsyncResult.success(undefined), "Could not X");
  toastCommandFailure(AsyncResult.failure(Cause.interrupt()), "Could not X");
  expect(add).not.toHaveBeenCalled();
});

it("still says that words were not saved when the request was cut off", () => {
  toastCommandFailure(AsyncResult.failure(Cause.interrupt()), "Could not save", {
    cutOffToo: true,
  });
  expect(add).toHaveBeenCalledTimes(1);
  expect(add.mock.calls[0]![0]).toMatchObject({ type: "error", title: "Could not save" });
});
