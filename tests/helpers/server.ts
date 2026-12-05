import Fastify, { type FastifyInstance } from "fastify";

import { getDatabase } from "@/db/index";
import { registerCore } from "@/server/create-server";
import createRoute from "@/routes/mindchunks/create/create.route";
import searchRoute from "@/routes/mindchunks/search/search.route";
import promoteRoute from "@/routes/mindchunks/promote/promote.route";
import outcomeRoute from "@/routes/outcome/outcome.route";
import upvoteRoute from "@/routes/vote/upvote.route";
import downvoteRoute from "@/routes/vote/downvote.route";
import metaRoute from "@/routes/meta/meta.route";

/**
 * the real hooks and routes without autoload (which imports files natively, past vitest's
 * aliases and mocks) or static files
 */
export async function buildTestServer(): Promise<FastifyInstance> {
  getDatabase();
  const fastify = Fastify();
  registerCore(fastify);
  for (const route of [
    createRoute,
    searchRoute,
    promoteRoute,
    outcomeRoute,
    upvoteRoute,
    downvoteRoute,
    metaRoute,
  ]) {
    await fastify.register(route);
  }
  await fastify.ready();
  return fastify;
}
