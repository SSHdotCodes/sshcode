import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const NoteId = TrimmedNonEmptyString.pipe(Schema.brand("NoteId"));
export type NoteId = typeof NoteId.Type;

const NoteText = TrimmedNonEmptyString.check(Schema.isMaxLength(10_000));

export const Note = Schema.Struct({
  id: NoteId,
  text: NoteText,
  done: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Note = typeof Note.Type;

export const NotesState = Schema.Struct({
  version: Schema.Literal(1),
  items: Schema.Array(Note),
});
export type NotesState = typeof NotesState.Type;

/** Mutations address individual items; a reorder moves only one item. */
export const NoteOperation = Schema.Union([
  Schema.Struct({ type: Schema.Literal("add"), id: NoteId, text: NoteText }),
  Schema.Struct({
    type: Schema.Literal("updateText"),
    id: NoteId,
    text: NoteText,
    expectedText: Schema.optionalKey(NoteText),
    /** An earlier save from this editor can still be on its way. */
    pendingText: Schema.optionalKey(NoteText),
  }),
  Schema.Struct({ type: Schema.Literal("setDone"), id: NoteId, done: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("delete"),
    id: NoteId,
    expectedUpdatedAt: Schema.optionalKey(IsoDateTime),
  }),
  Schema.Struct({
    type: Schema.Literal("reorder"),
    id: NoteId,
    beforeId: Schema.NullOr(NoteId),
  }),
  Schema.Struct({
    type: Schema.Literal("clearDone"),
    expectedDone: Schema.optionalKey(
      Schema.Array(Schema.Struct({ id: NoteId, updatedAt: IsoDateTime })),
    ),
  }),
]);
export type NoteOperation = typeof NoteOperation.Type;

export class NotesError extends Schema.TaggedError<NotesError>()("NotesError", {
  operation: Schema.Literals(["read", "decode", "write", "conflict"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    if (this.operation === "conflict") return "The ideas changed. Check them and try again.";
    return `The notes could not be ${this.operation === "write" ? "saved" : "read"}. Try again.`;
  }
}
