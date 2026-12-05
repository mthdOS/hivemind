import { Type } from "@sinclair/typebox";

export const promoteSchema = {
  params: Type.Object({
    mindchunk_id: Type.String(),
  }),
  response: {
    200: Type.Object({
      id: Type.String(),
      layer: Type.String(),
      // set when an equal item already existed in the project and this one was folded into it
      superseded_by: Type.Optional(Type.String()),
    }),
    403: Type.Object({
      message: Type.String(),
    }),
    404: Type.Object({
      message: Type.String(),
    }),
    409: Type.Object({
      message: Type.String(),
    }),
  },
};

export type PromoteSchema = typeof promoteSchema;
