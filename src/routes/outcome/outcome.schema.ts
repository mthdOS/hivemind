import { Type } from "@sinclair/typebox";

export const outcomeSchema = {
  body: Type.Object({
    outcome: Type.Union([Type.Literal("success"), Type.Literal("failure")]),
  }),
  response: {
    200: Type.Object({
      recorded: Type.Boolean(),
      promoted_to_project: Type.Number(),
    }),
    400: Type.Object({
      message: Type.String(),
    }),
  },
};

export type OutcomeSchema = typeof outcomeSchema;
