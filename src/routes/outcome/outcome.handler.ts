import { FReq, FRes } from "@/types/fastify-typebox";
import { OutcomeSchema } from "./outcome.schema";
import { getDatabase } from "@/db/index";
import { onSessionOutcome } from "@/memory/promote";

/**
 * Report whether the session's task succeeded. Every mindchunk the session was shown gets
 * this outcome (its usefulness), and on success the session's own notes move to the
 * project. Reporting again replaces the earlier outcome.
 */
const createOutcomeHandler = () => {
  return async (req: FReq<OutcomeSchema>, res: FRes<OutcomeSchema>) => {
    const sessionKey = req.sessionKey;
    if (!sessionKey) {
      return res.status(400).send({ message: "outcome needs an x-hivemind-session header" });
    }

    getDatabase()
      .prepare(
        `INSERT INTO session_outcomes (session_key, agent_id, project_key, outcome, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_key) DO UPDATE SET outcome = excluded.outcome,
           created_at = excluded.created_at`,
      )
      .run(sessionKey, req.agentId, req.projectKey ?? null, req.body.outcome, Date.now());

    const { promotedToProject } = await onSessionOutcome(sessionKey);

    return res.status(200).send({ recorded: true, promoted_to_project: promotedToProject });
  };
};

export default createOutcomeHandler;
