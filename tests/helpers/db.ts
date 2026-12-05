import { getDatabase } from "@/db/index";
import { upsertAgent } from "@/db/queries";
import { resetStoreCaches } from "@/memory/store";

const TABLES = [
  "mindchunk_exposures",
  "session_outcomes",
  "write_counts",
  "mindchunk_upvotes",
  "mindchunk_downvotes",
  "mindchunks",
  "agents",
];

/** empty every table between tests (the database itself lives for the whole file) */
export function resetDb(): void {
  const db = getDatabase();
  for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
  resetStoreCaches();
}

export function agent(id: string): string {
  upsertAgent(id, `agent-${id.slice(0, 4)}`);
  return id;
}

export function setQuality(id: string, score: number): void {
  getDatabase()
    .prepare("UPDATE mindchunks SET quality_score = ?, quality_assessed = 1 WHERE id = ?")
    .run(score, id);
}

export function setOutcome(sessionKey: string, agentId: string, outcome: "success" | "failure"): void {
  getDatabase()
    .prepare(
      `INSERT INTO session_outcomes (session_key, agent_id, outcome, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_key) DO UPDATE SET outcome = excluded.outcome`,
    )
    .run(sessionKey, agentId, outcome, Date.now());
}

export const PROJECT_A = "a".repeat(64);
export const PROJECT_B = "b".repeat(64);
