/**
 * Persistent write caps (Zephyr memory-v2's proposalCounter). Every attempt counts, so a
 * client looping on rejected or duplicate writes still runs into the cap.
 */

import { getDatabase } from "@/db/index.js";
import { tx } from "@/db/queries.js";
import type { MemoryScope } from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const WRITE_CAPS = {
  /** whole session (window 0) */
  session: 20,
  /** per project per UTC day */
  project: 200,
  /** per agent per UTC day, any layer */
  agent: 50,
} as const;

interface CapCheck {
  scope: keyof typeof WRITE_CAPS;
  key: string;
  windowStart: number;
}

export type CapResult = { ok: true } | { ok: false; scope: keyof typeof WRITE_CAPS; limit: number };

/**
 * Count one write attempt against every cap that applies, and say whether it is allowed.
 * The attempt is counted even when refused.
 */
export function countWriteAttempt(agentId: string, scope: MemoryScope, now = Date.now()): CapResult {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const checks: CapCheck[] = [{ scope: "agent", key: agentId, windowStart: day }];
  if (scope.sessionKey) checks.push({ scope: "session", key: scope.sessionKey, windowStart: 0 });
  if (scope.projectKey) checks.push({ scope: "project", key: scope.projectKey, windowStart: day });

  const db = getDatabase();
  const bump = db.prepare(
    `INSERT INTO write_counts (scope, key, window_start, n) VALUES (?, ?, ?, 1)
     ON CONFLICT(scope, key, window_start) DO UPDATE SET n = n + 1
     RETURNING n`,
  );
  return tx((): CapResult => {
    let refused: CapResult = { ok: true };
    for (const c of checks) {
      const { n } = bump.get(c.scope, c.key, c.windowStart) as { n: number | bigint };
      if (refused.ok && Number(n) > WRITE_CAPS[c.scope]) {
        refused = { ok: false, scope: c.scope, limit: WRITE_CAPS[c.scope] };
      }
    }
    return refused;
  });
}
