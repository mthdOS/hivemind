/**
 * Session items expire SESSION_TTL_MS after they were stored unless promoted. Expired items
 * are kept (status 'expired'), never deleted. Reads also filter on expires_at, so the
 * sweep is housekeeping, not correctness.
 */

import { getDatabase } from "@/db/index.js";
import { nextChangeSeq, tx } from "@/db/queries.js";

const HOUR_MS = 60 * 60 * 1000;
const WRITE_COUNT_RETENTION_MS = 3 * 24 * HOUR_MS;

/** mark expired session items; returns how many changed */
export function expireSessionItems(now = Date.now()): number {
  const db = getDatabase();
  return tx(() => {
    const ids = db
      .prepare(
        `SELECT id FROM mindchunks
         WHERE layer = 'session' AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(now) as { id: string }[];
    const mark = db.prepare(
      `UPDATE mindchunks SET status = 'expired', version = version + 1, change_seq = ?,
         updated_at = ? WHERE id = ?`,
    );
    for (const { id } of ids) mark.run(nextChangeSeq(), now, id);
    // daily cap windows older than a few days are dead weight; session windows (0) are kept
    db.prepare("DELETE FROM write_counts WHERE window_start > 0 AND window_start < ?").run(
      now - WRITE_COUNT_RETENTION_MS,
    );
    return ids.length;
  });
}

/**
 * a row left 'promoting' by a crash mid-promotion goes back to active so a later trigger
 * retries it. (If the crash came after fabric accepted it, the retry inserts it again.)
 */
export function releaseStalePromotions(): number {
  const db = getDatabase();
  return tx(() => {
    const ids = db.prepare("SELECT id FROM mindchunks WHERE status = 'promoting'").all() as {
      id: string;
    }[];
    const release = db.prepare(
      `UPDATE mindchunks SET status = 'active', version = version + 1, change_seq = ?,
         updated_at = ? WHERE id = ?`,
    );
    for (const { id } of ids) release.run(nextChangeSeq(), Date.now(), id);
    return ids.length;
  });
}

let sweep: NodeJS.Timeout | null = null;

export function startMemoryHousekeeping(): void {
  releaseStalePromotions();
  expireSessionItems();
  if (sweep) return;
  sweep = setInterval(() => {
    try {
      expireSessionItems();
    } catch (error) {
      console.error({ error }, "session expiry sweep failed");
    }
  }, HOUR_MS);
  sweep.unref();
}

export function stopMemoryHousekeeping(): void {
  if (sweep) clearInterval(sweep);
  sweep = null;
}
