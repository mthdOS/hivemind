/**
 * Outcome-based usefulness (Zephyr memory-v2's exposures.ts).
 *
 * Every time search shows a session an item, that exposure is logged. When the session
 * reports success or failure, each exposure is decided. Usefulness is the Laplace-smoothed
 * success rate (successes + 1) / (decided + 2): 0.5 with no evidence. Votes count as half
 * an outcome each. The author's own sessions and votes never count, so nobody can promote
 * their own item.
 */

import { getDatabase } from "@/db/index.js";
import type { Mindchunk } from "@/db/queries.js";

export const VOTE_WEIGHT = 0.5;

export interface Usefulness {
  /** (successes + 1) / (decided + 2) */
  score: number;
  /** decided outcomes plus weighted votes */
  decided: number;
  /** decided outcomes only, excluding votes */
  outcomes: number;
  /** distinct sessions among the decided outcomes */
  sessions: number;
}

export function usefulnessOf(mindchunk: Pick<Mindchunk, "id" | "author_agent_id">): Usefulness {
  const db = getDatabase();
  const outcome = db
    .prepare(
      `SELECT
         SUM(CASE WHEN o.outcome = 'success' THEN 1 ELSE 0 END) AS successes,
         COUNT(*) AS decided,
         COUNT(DISTINCT e.session_key) AS sessions
       FROM mindchunk_exposures e
       JOIN session_outcomes o ON o.session_key = e.session_key
       WHERE e.mindchunk_id = ? AND e.agent_id != ? AND o.agent_id != ?`,
    )
    .get(mindchunk.id, mindchunk.author_agent_id, mindchunk.author_agent_id) as {
    successes: number | bigint | null;
    decided: number | bigint;
    sessions: number | bigint;
  };
  const votes = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM mindchunk_upvotes WHERE mindchunk_id = ? AND agent_id != ?) AS up,
         (SELECT COUNT(*) FROM mindchunk_downvotes WHERE mindchunk_id = ? AND agent_id != ?) AS down`,
    )
    .get(
      mindchunk.id,
      mindchunk.author_agent_id,
      mindchunk.id,
      mindchunk.author_agent_id,
    ) as { up: number | bigint; down: number | bigint };

  const outcomes = Number(outcome.decided);
  const successes = Number(outcome.successes ?? 0) + VOTE_WEIGHT * Number(votes.up);
  const decided = outcomes + VOTE_WEIGHT * (Number(votes.up) + Number(votes.down));
  return {
    score: (successes + 1) / (decided + 2),
    decided,
    outcomes,
    sessions: Number(outcome.sessions),
  };
}
