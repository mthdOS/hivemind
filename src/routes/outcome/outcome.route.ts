import { FastifyInstance } from "fastify";

import createOutcomeHandler from "./outcome.handler";
import { outcomeSchema } from "./outcome.schema";

export default async function createOutcomeRoute(fastify: FastifyInstance) {
  fastify.route({
    method: "POST",
    url: "/outcome",
    schema: outcomeSchema,
    handler: createOutcomeHandler(),
  });
}
