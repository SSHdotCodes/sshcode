// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";

import {
  fileCommentDraftKey,
  type FileCommentDraft,
  moveFileCommentDrafts,
  moveFileCommentsInMessageBox,
  useFileCommentDrafts,
} from "./fileCommentDrafts";

const environmentId = EnvironmentId.make("computer");
const chat = { environmentId, threadId: ThreadId.make("chat") };
const draftOf = (text: string): FileCommentDraft => ({
  entry: { id: text, kind: "draft", startLine: 1, endLine: 1, text },
  contents: "one",
});

it("takes the comments in a renamed folder along, and no others", () => {
  const written: ReadonlyArray<readonly [cwd: string, path: string, after: string]> = [
    ["/work", "src/a.ts", "lib/a.ts"],
    ["/work", 'src/deep/"b".ts', 'lib/deep/"b".ts'],
    ["/work", "src2/a.ts", "src2/a.ts"],
    ["/work2", "src/a.ts", "src/a.ts"],
  ];
  const { setDraft } = useFileCommentDrafts.getState();
  for (const [cwd, path] of written)
    setDraft(fileCommentDraftKey(chat, environmentId, cwd, path), draftOf(path));
  moveFileCommentDrafts(environmentId, "/work", "src", "lib");
  expect(useFileCommentDrafts.getState().byFile).toEqual(
    Object.fromEntries(
      written.map(([cwd, path, after]) => [
        fileCommentDraftKey(chat, environmentId, cwd, after),
        draftOf(path),
      ]),
    ),
  );
});

it("names a renamed file in the comments that wait in the message box", () => {
  const comment = (id: string, filePath: string, more = {}) => ({
    ...buildFileReviewComment({
      id,
      filePath,
      startLine: 1,
      endLine: 1,
      text: id,
      contents: "one",
    }),
    ...more,
  });
  const { addReviewComment, getComposerDraft } = useComposerDraftStore.getState();
  addReviewComment(chat, comment("first", "src/a.ts"));
  addReviewComment(chat, comment("other", "src2/a.ts"));
  addReviewComment(chat, comment("diff", "src/a.ts", { sectionId: "turn-1" }));
  const { prompt } = getComposerDraft(chat)!;
  moveFileCommentsInMessageBox(chat, "src", "lib");
  const draft = getComposerDraft(chat)!;
  expect(draft.prompt).toBe(prompt);
  expect(draft.reviewComments).toHaveLength(3);
  expect(draft.reviewComments).toEqual(
    expect.arrayContaining([
      comment("first", "lib/a.ts"),
      comment("other", "src2/a.ts"),
      comment("diff", "src/a.ts", { sectionId: "turn-1" }),
    ]),
  );
});
