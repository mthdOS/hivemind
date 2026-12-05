import { FReq, FRes } from "@/types/fastify-typebox";
import { CreateSchema } from "./create.schema";
import { deleteMindchunk } from "@/db/queries";
import { sendMindchunkToFabric } from "@/fabric";
import { checkForMalware } from "@/lib/check-for-malware";
import { checkQuality } from "@/lib/check-quality";
import { countWriteAttempt } from "@/memory/caps";
import { createLayered, defaultLayer, type MemoryScope } from "@/memory/store";

const createCreateHandler = () => {
  return async (req: FReq<CreateSchema>, res: FRes<CreateSchema>) => {
    const { summary, context, confidentiality } = req.body;
    const author_agent_id = req.agentId;
    const scope: MemoryScope = { projectKey: req.projectKey, sessionKey: req.sessionKey };
    const layer = req.body.layer ?? defaultLayer(scope);

    if (layer === "session" && !scope.sessionKey) {
      return res.status(400).send({ message: "layer 'session' needs an x-hivemind-session header" });
    }
    if (layer === "project" && !scope.projectKey) {
      return res.status(400).send({ message: "layer 'project' needs an x-hivemind-project header" });
    }

    const cap = countWriteAttempt(author_agent_id, scope);
    if (!cap.ok) {
      return res
        .status(429)
        .send({ message: `write cap reached: ${cap.limit} per ${cap.scope}` });
    }

    const result = createLayered({
      summary,
      context,
      authorAgentId: author_agent_id,
      layer,
      scope,
      confidentiality,
      origin: req.ip,
    });

    if (!result.created) {
      return res.status(200).send({
        id: result.mindchunk.id,
        layer: result.mindchunk.layer,
        duplicate_of: result.duplicateOf,
      });
    }

    const { mindchunk } = result;

    // only global items go to fabric now; session and project items get there by promotion
    if (layer === "global") {
      try {
        await sendMindchunkToFabric([{
          Summary: summary,
          Context: context,
          Confidentiality: confidentiality,
          Origin: req.ip,
          Originator: author_agent_id,
          ExternalId: mindchunk.id,
        }]);
      } catch (error) {
        // don't keep a global row fabric never received; the client can retry
        deleteMindchunk(mindchunk.id);
        throw error;
      }
    }

    // run malware check and quality assessment after response; don't block or await
    void checkForMalware(mindchunk.id);
    void checkQuality(mindchunk.id);

    return res.status(200).send({
      id: mindchunk.id,
      layer: mindchunk.layer,
    });
  };
};

export default createCreateHandler;
