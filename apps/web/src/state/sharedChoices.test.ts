import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "../hooks/useLocalStorage";
import { noteFollowUpChoice, updateSharedChoices } from "./sharedChoices";

it("an older window changing follow-up keeps newer local choices and Overview marks", () => {
  const key = "t3code:shared-choices:v1";
  const saved = {
    futureChoice: { value: "other", at: 9 },
    overviewDone: { first: 10, second: 20, future: { at: 30 } },
  };
  try {
    setLocalStorageItem(key, saved, Schema.Unknown);
    noteFollowUpChoice("queue", 25);
    expect(getLocalStorageItem(key, Schema.Unknown)).toEqual({
      ...saved,
      followUp: { value: "queue", at: 25 },
    });
  } finally {
    removeLocalStorageItem(key);
  }
});

it("an older window keeps the other choices when one has a value of a newer build", () => {
  const key = "t3code:shared-choices:v1";
  const saved = {
    followUp: { value: "future-mode", at: 10 },
    usageRings: { shown: {}, combined: [], at: 5 },
    overviewDone: { first: 10, second: 20 },
  };
  try {
    setLocalStorageItem(key, saved, Schema.Unknown);
    updateSharedChoices((choices) => ({
      ...choices,
      usageShownAs: { value: "bars", at: 25 },
    }));
    expect(getLocalStorageItem(key, Schema.Unknown)).toEqual({
      ...saved,
      usageShownAs: { value: "bars", at: 25 },
    });
  } finally {
    removeLocalStorageItem(key);
  }
});
