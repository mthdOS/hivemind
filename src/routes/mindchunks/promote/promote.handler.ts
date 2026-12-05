import { FReq, FRes } from "@/types/fastify-typebox";
import { PromoteSchema } from "./promote.schema";
import { getMindchunk } from "@/db/queries";
import { inBackground, promoteToProject, tryPromoteToGlobal } from "@/memory/promote";

/**
 * Explicitly move a session item into its project. Only the session that stored it (or
 * its author) may. project -> global is never explicit: it has to be earned.
 */
const createPromoteHandler = () => {
  return async (req: FReq<PromoteSchema>, res: FRes<PromoteSchema>) => {
    const { mindchunk_id } = req.params;
    const mindchunk = getMindchunk(mindchunk_id);
    if (!mindchunk || mindchunk.layer === "session" && mindchunk.status === "expired") {
      return res.status(404).send({ message: "Mindchunk not found" });
    }

    const own =
      (req.sessionKey !== undefined && req.sessionKey === mindchunk.session_key) ||
      req.agentId === mindchunk.author_agent_id;
    if (!own) {
      return res.status(403).send({ message: "only the session or agent that stored it may promote it" });
    }

    const result = promoteToProject(mindchunk_id, { explicit: true });
    if (!result.ok) {
      return res.status(409).send({ message: `cannot promote: ${result.reason}` });
    }
    if (!result.supersededBy) inBackground(() => tryPromoteToGlobal(mindchunk_id));

    return res.status(200).send({
      id: result.mindchunk.id,
      layer: result.mindchunk.layer,
      superseded_by: result.supersededBy,
    });
  };
};

export default createPromoteHandler;
