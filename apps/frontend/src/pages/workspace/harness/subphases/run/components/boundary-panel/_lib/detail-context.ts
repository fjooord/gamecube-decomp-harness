import { Schema } from "effect";

/** The boundary step whose full detail the drawer shows. */
export const BoundaryDetailTarget = Schema.Struct({
  epochId: Schema.String,
  attempt: Schema.Number,
  step: Schema.String,
});
export type BoundaryDetailTarget = typeof BoundaryDetailTarget.Type;
