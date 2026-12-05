import { Type } from "@sinclair/typebox";

export const createSchema = {
  body: Type.Object({
    summary: Type.String(),
    context: Type.String(),
    confidentiality: Type.Number({ minimum: 0, maximum: 100 }), // 0 = public, 100 = private
    // session: this agent session only; project: every agent on the same repo;
    // global: fabric. defaults to project when x-hivemind-project is sent, else global.
    layer: Type.Optional(
      Type.Union([Type.Literal("session"), Type.Literal("project"), Type.Literal("global")]),
    ),
  }),
  response: {
    200: Type.Object({
      id: Type.String(),
      layer: Type.String(),
      duplicate_of: Type.Optional(Type.String()),
    }),
    400: Type.Object({
      message: Type.String(),
    }),
    403: Type.Object({
      message: Type.String(),
    }),
    429: Type.Object({
      message: Type.String(),
    }),
  },
};

export type CreateSchema = typeof createSchema;
