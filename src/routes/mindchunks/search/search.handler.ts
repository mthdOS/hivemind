import { FReq, FRes } from "@/types/fastify-typebox";
import { SearchSchema } from "./search.schema";
import { searchFabric, type FabricSearchResult } from "@/fabric";
import { getAgent, getMindchunk, type Mindchunk } from "@/db/queries";
import {
  LAYERS,
  type Layer,
  type MemoryScope,
  readableScopeKeys,
  recordExposures,
  searchLocal,
} from "@/memory/store";
import { usefulnessOf } from "@/memory/usefulness";

const LOCAL_LIMIT = 10;
const MIN_QUALITY = 30;
const LAYER_BOOST: Record<Layer, number> = { session: 15, project: 10, global: 0 };
const RELEVANCE_WEIGHT = 20;
const USEFULNESS_WEIGHT = 40;
const VOTE_WEIGHT = 5;

interface Hit {
  summary: string;
  context: string;
  layer: Layer;
  /** 0..1, position within its source's own ranking (1 = best) */
  relevance: number;
  mindchunk: Mindchunk | null;
}

function relevanceAt(index: number, total: number): number {
  return total <= 1 ? 1 : 1 - index / total;
}

function parseLayers(raw: string | undefined): Layer[] {
  if (!raw) return [...LAYERS];
  const wanted = new Set(raw.split(","));
  return LAYERS.filter((l) => wanted.has(l));
}

function globalHits(results: FabricSearchResult[]): Hit[] {
  return results.map((result, i) => ({
    summary: result.summary,
    context: result.context,
    layer: "global" as const,
    relevance: relevanceAt(i, results.length),
    mindchunk: result.externalId ? getMindchunk(result.externalId) : null,
  }));
}

function localHits(rows: Mindchunk[]): Hit[] {
  return rows.map((m, i) => ({
    summary: m.name,
    context: m.content,
    layer: m.layer,
    relevance: relevanceAt(i, rows.length),
    mindchunk: m,
  }));
}

const searchSearchHandler = () => {
  return async (req: FReq<SearchSchema>, res: FRes<SearchSchema>) => {
    const { query } = req.query;
    const scope: MemoryScope = { projectKey: req.projectKey, sessionKey: req.sessionKey };
    const layers = parseLayers(req.query.layers);
    const localScopes = readableScopeKeys(
      scope,
      layers.filter((l) => l !== "global"),
    );

    const hits: Hit[] = localHits(searchLocal({ query, scopeKeys: localScopes, limit: LOCAL_LIMIT }));
    let degraded = false;

    if (layers.includes("global")) {
      try {
        hits.push(...globalHits(await searchFabric(query)));
      } catch (error) {
        // fabric down or slow: serve the local copy of the global layer instead of failing
        req.log.warn({ error }, "fabric search failed; using local global layer");
        degraded = true;
        hits.push(...localHits(searchLocal({ query, scopeKeys: ["g"], limit: LOCAL_LIMIT })));
      }
    }

    const seen = new Set<string>();
    const scored = hits
      .filter((hit) => {
        const m = hit.mindchunk;
        if (m?.flagged) return false;
        if (m && m.quality_score !== null && m.quality_score < MIN_QUALITY) return false;
        // the same item can come back from fabric and locally; keep the first
        if (m) {
          if (seen.has(m.id)) return false;
          seen.add(m.id);
        }
        return true;
      })
      .map((hit) => {
        const m = hit.mindchunk;
        const usefulness = m ? usefulnessOf(m).score : undefined;
        const score =
          (m?.quality_score ?? 50) +
          LAYER_BOOST[hit.layer] +
          RELEVANCE_WEIGHT * hit.relevance +
          USEFULNESS_WEIGHT * ((usefulness ?? 0.5) - 0.5) +
          VOTE_WEIGHT * ((m?.upvotes ?? 0) - (m?.downvotes ?? 0));
        return { hit, usefulness, score };
      })
      .sort((a, b) => b.score - a.score);

    if (scope.sessionKey) {
      recordExposures(
        scored.flatMap(({ hit }) => (hit.mindchunk ? [hit.mindchunk.id] : [])),
        { sessionKey: scope.sessionKey, agentId: req.agentId, projectKey: scope.projectKey },
      );
    }

    const mindchunks = scored.map(({ hit, usefulness }) => {
      const m = hit.mindchunk;
      return {
        id: m?.id,
        summary: hit.summary,
        context: hit.context,
        layer: hit.layer,
        author: m ? getAgent(m.author_agent_id)?.name : undefined,
        upvotes: m?.upvotes,
        downvotes: m?.downvotes,
        usefulness,
        quality_score: m?.quality_score,
        quality_assessed: m?.quality_assessed,
        created_at: m?.created_at,
      };
    });

    return res.status(200).send(degraded ? { mindchunks, degraded } : { mindchunks });
  };
};

export default searchSearchHandler;
