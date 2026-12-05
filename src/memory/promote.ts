/**
 * Promotion between layers (Zephyr memory-v2's quarantine -> active and board -> project).
 *
 * session -> project: when the session reports success and the item passed the quality
 * check, or when the agent asks for it explicitly.
 *
 * project -> global (the only path into fabric for layered items), all of:
 *   confidentiality <= 30, not flagged, quality >= 60, net votes >= 0, and either
 *   usefulness >= 0.7 over >= 3 decided outcomes from >= 2 sessions (author excluded), or a
 *   near-duplicate held independently by another project.
 *
 * Promotion is in place (same id, so votes and exposures carry over). The global step
 * claims the row by compare-and-set ('promoting'), sends to fabric, and only then marks it
 * global; if fabric fails the row goes back to active in its project and a later trigger
 * retries.
 */

import { getMindchunk, type Mindchunk } from "@/db/queries.js";
import { getDatabase } from "@/db/index.js";
import { sendMindchunkToFabric } from "@/fabric/index.js";
import {
  findCorroboration,
  findExact,
  findNearDuplicate,
  scopeKeyFor,
  updateVersioned,
} from "./store.js";
import { usefulnessOf } from "./usefulness.js";

export const PROMOTION = {
  projectMinQuality: 50,
  globalMinQuality: 60,
  globalMaxConfidentiality: 30,
  globalMinUsefulness: 0.7,
  globalMinOutcomes: 3,
  globalMinSessions: 2,
} as const;

export type ProjectPromotion =
  | { ok: true; mindchunk: Mindchunk; supersededBy?: string }
  | { ok: false; reason: string };

/** move a session item into its project, or fold it into an equal project item */
export function promoteToProject(id: string, options: { explicit: boolean }): ProjectPromotion {
  const m = getMindchunk(id);
  if (!m) return { ok: false, reason: "not found" };
  if (m.layer !== "session") return { ok: false, reason: `already in ${m.layer}` };
  if (m.status !== "active") return { ok: false, reason: `status is ${m.status}` };
  if (m.flagged) return { ok: false, reason: "flagged" };
  if (!m.project_key) return { ok: false, reason: "stored without a project" };
  if (!options.explicit && (m.quality_score ?? -1) < PROMOTION.projectMinQuality) {
    return { ok: false, reason: "quality not assessed or below threshold" };
  }
  const projectScope = scopeKeyFor("project", { projectKey: m.project_key });
  if (!projectScope) return { ok: false, reason: "stored without a project" };

  const existing =
    findExact(projectScope, m.content_hash) ??
    findNearDuplicate(m.name, m.content, [projectScope, "g"], m.id);
  if (existing) {
    const result = updateVersioned(
      m.id,
      () => ({ status: "superseded", superseded_by: existing.id }),
      { expectVersion: m.version },
    );
    return result.ok
      ? { ok: true, mindchunk: existing, supersededBy: existing.id }
      : { ok: false, reason: result.reason };
  }

  const result = updateVersioned(
    m.id,
    () => ({
      layer: "project",
      scope_key: projectScope,
      expires_at: null,
      promoted_from: "session",
      promoted_at: Date.now(),
    }),
    { expectVersion: m.version },
  );
  return result.ok ? { ok: true, mindchunk: result.mindchunk } : { ok: false, reason: result.reason };
}

/** why a project item may not go global yet, or null when it may */
export function globalIneligibility(m: Mindchunk): string | null {
  if (m.layer !== "project") return `in ${m.layer}`;
  if (m.status !== "active") return `status is ${m.status}`;
  if (m.flagged) return "flagged";
  if (m.confidentiality > PROMOTION.globalMaxConfidentiality) return "confidential";
  if ((m.quality_score ?? -1) < PROMOTION.globalMinQuality) {
    return "quality not assessed or below threshold";
  }
  if (m.upvotes - m.downvotes < 0) return "net downvoted";

  const u = usefulnessOf(m);
  const proven =
    u.score >= PROMOTION.globalMinUsefulness &&
    u.outcomes >= PROMOTION.globalMinOutcomes &&
    u.sessions >= PROMOTION.globalMinSessions;
  if (proven) return null;
  if (findCorroboration(m)) return null;
  return "not yet proven useful or corroborated";
}

export type GlobalPromotion = "promoted" | "ineligible" | "busy" | "superseded" | "failed";

const inFlight = new Set<string>();

export async function tryPromoteToGlobal(id: string): Promise<GlobalPromotion> {
  if (inFlight.has(id)) return "busy";
  inFlight.add(id);
  try {
    const m = getMindchunk(id);
    if (!m || globalIneligibility(m) !== null) return "ineligible";

    const existing = findExact("g", m.content_hash) ?? findNearDuplicate(m.name, m.content, ["g"], m.id);
    if (existing) {
      const r = updateVersioned(
        m.id,
        () => ({ status: "superseded", superseded_by: existing.id }),
        { expectVersion: m.version },
      );
      return r.ok ? "superseded" : "busy";
    }

    const claim = updateVersioned(m.id, () => ({ status: "promoting" }), {
      expectVersion: m.version,
    });
    if (!claim.ok) return "busy";

    try {
      await sendMindchunkToFabric([
        {
          Summary: m.name,
          Context: m.content,
          Confidentiality: m.confidentiality,
          Origin: m.origin ?? "hivemind-promotion",
          Originator: m.author_agent_id,
          ExternalId: m.id,
        },
      ]);
    } catch (error) {
      console.error({ mindchunkId: id, error }, "promotion to fabric failed; will retry later");
      updateVersioned(m.id, (c) => (c.status === "promoting" ? { status: "active" } : null));
      return "failed";
    }

    const done = updateVersioned(m.id, () => ({
      status: "active",
      layer: "global",
      scope_key: "g",
      promoted_from: "project",
      promoted_at: Date.now(),
    }));
    if (!done.ok) {
      console.error({ mindchunkId: id, reason: done.reason }, "sent to fabric but not marked global");
    }
    return "promoted";
  } finally {
    inFlight.delete(id);
  }
}

// ============================================================================
// Triggers
// ============================================================================

const pending = new Set<Promise<unknown>>();

/** run promotion work after the response; errors are logged, never thrown */
export function inBackground(work: () => Promise<unknown>): void {
  const p = work()
    .catch((error: unknown) => console.error({ error }, "background promotion failed"))
    .finally(() => pending.delete(p));
  pending.add(p);
}

/** wait for background promotion work (tests, graceful shutdown) */
export async function settlePromotions(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled(pending);
}

function sessionSucceeded(sessionKey: string | null): boolean {
  if (!sessionKey) return false;
  const row = getDatabase()
    .prepare("SELECT outcome FROM session_outcomes WHERE session_key = ?")
    .get(sessionKey) as { outcome: string } | undefined;
  return row?.outcome === "success";
}

/**
 * after a session reports its outcome: on success, its own session items move to the
 * project; then every project item the session was shown is checked for global.
 */
export async function onSessionOutcome(sessionKey: string): Promise<{ promotedToProject: number }> {
  const db = getDatabase();
  let promotedToProject = 0;
  const candidates = new Set<string>();

  if (sessionSucceeded(sessionKey)) {
    const own = db
      .prepare("SELECT id FROM mindchunks WHERE scope_key = ? AND status = 'active'")
      .all(`s:${sessionKey}`) as { id: string }[];
    for (const { id } of own) {
      const r = promoteToProject(id, { explicit: false });
      if (r.ok && !r.supersededBy) {
        promotedToProject++;
        candidates.add(id);
      }
    }
  }

  const exposed = db
    .prepare(
      `SELECT m.id FROM mindchunk_exposures e JOIN mindchunks m ON m.id = e.mindchunk_id
       WHERE e.session_key = ? AND m.layer = 'project' AND m.status = 'active'`,
    )
    .all(sessionKey) as { id: string }[];
  for (const { id } of exposed) candidates.add(id);

  inBackground(async () => {
    for (const id of candidates) await tryPromoteToGlobal(id);
  });
  return { promotedToProject };
}

/** after a vote or a finished quality check */
export function onMindchunkSignal(id: string): void {
  const m = getMindchunk(id);
  if (!m) return;
  if (m.layer === "session" && sessionSucceeded(m.session_key)) {
    promoteToProject(id, { explicit: false });
  }
  inBackground(() => tryPromoteToGlobal(id));
}
