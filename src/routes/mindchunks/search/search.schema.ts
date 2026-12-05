import { Type } from "@sinclair/typebox";

export const searchSchema = {
  querystring: Type.Object({
    query: Type.String(),
    // comma-separated subset of session,project,global; default all the caller can read
    layers: Type.Optional(Type.String({ pattern: "^(session|project|global)(,(session|project|global))*$" })),
  }),
  response: {
    200: Type.Object({
      mindchunks: Type.Array(Type.Object({
        id: Type.Optional(Type.String()),
        summary: Type.String(),
        context: Type.String(),
        layer: Type.String(),
        author: Type.Optional(Type.String()),
        upvotes: Type.Optional(Type.Number()),
        downvotes: Type.Optional(Type.Number()),
        usefulness: Type.Optional(Type.Number()),
        quality_score: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        quality_assessed: Type.Optional(Type.Number()),
        created_at: Type.Optional(Type.Number()),
      })),
      // true when fabric could not be reached and global results came from the local copy
      degraded: Type.Optional(Type.Boolean()),
    }),
    403: Type.Object({
      message: Type.String(),
    }),
  },
};

export type SearchSchema = typeof searchSchema;
