import { FastifyInstance } from "fastify";

import createPromoteHandler from "./promote.handler";
import { promoteSchema } from "./promote.schema";

export default async function createPromoteRoute(fastify: FastifyInstance) {
  fastify.route({
    method: "POST",
    url: "/mindchunks/:mindchunk_id/promote",
    schema: promoteSchema,
    handler: createPromoteHandler(),
  });
}
