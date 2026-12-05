/**
 * Layered mindchunk store: session -> project -> global.
 *
 * session and project items live only in hivemind's sqlite; global items are the ones in
 * fabric. Writes are versioned (every write bumps `version` and takes a new `change_seq`
 * in the same transaction) so promotion can compare-and-set, as in Zephyr memory-v2's
 * memoryItemStore.
 */

import { randomUUID } from "node:crypto";

import { getDatabase } from "@/db/index.js";
import { getMindchunk, type Mindchunk, nextChangeSeq, tx } from "@/db/queries.js";
import { chunkText, contentHash, nearestDuplicate } from "./embed.js";

export const LAYERS = ["session", "project", "global"] as const;
export type Layer = (typeof LAYERS)[number];

/** the caller's identity beyond its agent id; both parts optional (old clients send neither) */
export interface MemoryScope {
  sessionKey?: string;
  projectKey?: string;
}

/** session items not promoted within this long expire (never deleted) */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DUPLICATE_CANDIDATES = 50;
const MAX_QUERY_TOKENS = 32;

export function scopeKeyFor(layer: Layer, scope: MemoryScope): string | null {
  switch (layer) {
    case "session": {
      return scope.sessionKey ? `s:${scope.sessionKey}` : null;
    }
    case "project": {
      return scope.projectKey ? `p:${scope.projectKey}` : null;
    }
    case "global": {
      return "g";
    }
  }
}

/** the scope keys a caller may read, narrowest first */
export function readableScopeKeys(scope: MemoryScope, layers: readonly Layer[] = LAYERS): string[] {
  return layers
    .map((layer) => scopeKeyFor(layer, scope))
    .filter((k): k is string => k !== null);
}

/** the layer a write lands in when the caller does not name one */
export function defaultLayer(scope: MemoryScope): Layer {
  return scope.projectKey ? "project" : "global";
}

// ============================================================================
// Reads
// ============================================================================

let ftsAvailable: boolean | null = null;

function hasFts(): boolean {
  if (ftsAvailable === null) {
    const row = getDatabase()
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mindchunks_fts'")
      .get();
    ftsAvailable = row !== undefined;
  }
  return ftsAvailable;
}

/** for tests that swap databases */
export function resetStoreCaches(): void {
  ftsAvailable = null;
}

function queryTokens(query: string): string[] {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(tokens)].slice(0, MAX_QUERY_TOKENS);
}

const LIVE = "m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > ?) AND m.flagged = 0";

/**
 * full-text search over the given scopes, best match first. Falls back to LIKE when the
 * fts5 table is missing. Only live (active, unexpired, unflagged) items.
 */
export function searchLocal(params: {
  query: string;
  scopeKeys: readonly string[];
  limit?: number;
  excludeScopeKeys?: readonly string[];
}): Mindchunk[] {
  const tokens = queryTokens(params.query);
  if (tokens.length === 0 || params.scopeKeys.length === 0) return [];
  const db = getDatabase();
  const limit = Math.min(params.limit ?? 10, 100);
  const scopeIn = params.scopeKeys.map(() => "?").join(", ");

  if (hasFts()) {
    const match = tokens.map((t) => `"${t}"`).join(" OR ");
    return db
      .prepare(
        `SELECT m.* FROM mindchunks_fts f JOIN mindchunks m ON m.id = f.id
         WHERE mindchunks_fts MATCH ? AND m.scope_key IN (${scopeIn}) AND ${LIVE}
         ORDER BY bm25(mindchunks_fts, 0, 2.0, 1.0) LIMIT ?`,
      )
      .all(match, ...params.scopeKeys, Date.now(), limit) as unknown as Mindchunk[];
  }

  const like = tokens.map(() => "(m.name LIKE ? OR m.content LIKE ?)").join(" OR ");
  const likeArgs = tokens.flatMap((t) => [`%${t}%`, `%${t}%`]);
  return db
    .prepare(
      `SELECT m.* FROM mindchunks m
       WHERE (${like}) AND m.scope_key IN (${scopeIn}) AND ${LIVE}
       ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(...likeArgs, ...params.scopeKeys, Date.now(), limit) as unknown as Mindchunk[];
}

/**
 * candidates for near-duplicate comparison: the best full-text matches for `text` in the
 * given scopes (a linear scan of a whole scope would not scale for the global layer).
 * Includes flagged items: a near copy of flagged content is still a copy.
 */
function duplicateCandidates(text: string, scopeKeys: readonly string[]): Mindchunk[] {
  const tokens = queryTokens(text);
  if (tokens.length === 0 || scopeKeys.length === 0) return [];
  const db = getDatabase();
  const scopeIn = scopeKeys.map(() => "?").join(", ");
  const live = "m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > ?)";
  if (hasFts()) {
    return db
      .prepare(
        `SELECT m.* FROM mindchunks_fts f JOIN mindchunks m ON m.id = f.id
         WHERE mindchunks_fts MATCH ? AND m.scope_key IN (${scopeIn}) AND ${live}
         ORDER BY bm25(mindchunks_fts) LIMIT ?`,
      )
      .all(
        tokens.map((t) => `"${t}"`).join(" OR "),
        ...scopeKeys,
        Date.now(),
        DUPLICATE_CANDIDATES,
      ) as unknown as Mindchunk[];
  }
  return db
    .prepare(
      `SELECT m.* FROM mindchunks m WHERE m.scope_key IN (${scopeIn}) AND ${live}
       ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(...scopeKeys, Date.now(), DUPLICATE_CANDIDATES * 4) as unknown as Mindchunk[];
}

/** the nearest live near-duplicate of (summary, context) in the given scopes, or null */
export function findNearDuplicate(
  summary: string,
  context: string,
  scopeKeys: readonly string[],
  excludeId?: string,
): Mindchunk | null {
  const text = chunkText(summary, context);
  const candidates = duplicateCandidates(text, scopeKeys).filter((m) => m.id !== excludeId);
  const best = nearestDuplicate(
    text,
    candidates.map((m) => ({ id: m.id, text: chunkText(m.name, m.content) })),
  );
  return best ? (candidates.find((m) => m.id === best.id) ?? null) : null;
}

/**
 * A live, unflagged near-duplicate of `mindchunk` held in a *different* project: the
 * same knowledge reached independently, Zephyr's "held on two boards" signal.
 */
export function findCorroboration(mindchunk: Mindchunk): Mindchunk | null {
  const text = chunkText(mindchunk.name, mindchunk.content);
  const tokens = queryTokens(text);
  if (tokens.length === 0) return null;
  const db = getDatabase();
  const where = `m.layer = 'project' AND m.scope_key != ? AND m.id != ? AND ${LIVE}`;
  const candidates = (
    hasFts()
      ? db
          .prepare(
            `SELECT m.* FROM mindchunks_fts f JOIN mindchunks m ON m.id = f.id
             WHERE mindchunks_fts MATCH ? AND ${where}
             ORDER BY bm25(mindchunks_fts) LIMIT ?`,
          )
          .all(
            tokens.map((t) => `"${t}"`).join(" OR "),
            mindchunk.scope_key,
            mindchunk.id,
            Date.now(),
            DUPLICATE_CANDIDATES,
          )
      : db
          .prepare(`SELECT m.* FROM mindchunks m WHERE ${where} ORDER BY m.created_at DESC LIMIT ?`)
          .all(mindchunk.scope_key, mindchunk.id, Date.now(), DUPLICATE_CANDIDATES * 4)
  ) as unknown as Mindchunk[];
  const best = nearestDuplicate(
    text,
    candidates.map((m) => ({ id: m.id, text: chunkText(m.name, m.content) })),
  );
  return best ? (candidates.find((m) => m.id === best.id) ?? null) : null;
}

/** an item in `scopeKey` with exactly this content, if any */
export function findExact(scopeKey: string, hash: string | null): Mindchunk | null {
  if (!hash) return null;
  const row = getDatabase()
    .prepare("SELECT id FROM mindchunks WHERE scope_key = ? AND content_hash = ?")
    .get(scopeKey, hash) as { id: string } | undefined;
  return row ? getMindchunk(row.id) : null;
}

// ============================================================================
// Writes
// ============================================================================

export interface CreateLayeredParams {
  summary: string;
  context: string;
  authorAgentId: string;
  layer: Layer;
  scope: MemoryScope;
  confidentiality: number;
  origin?: string;
}

export type CreateLayeredResult =
  | { created: true; mindchunk: Mindchunk }
  | { created: false; mindchunk: Mindchunk; duplicateOf: string };

/** the scopes a new item in `layer` is checked against for duplicates: its own and wider */
function dedupeScopeKeys(layer: Layer, scope: MemoryScope): string[] {
  const from = LAYERS.indexOf(layer);
  return readableScopeKeys(scope, LAYERS.slice(from));
}

/**
 * Insert a mindchunk into a layer. Idempotent by content: an exact repeat (same normalized
 * text in the same scope) or a near-duplicate (cosine >= 0.92) in the same or a wider
 * layer returns the existing item instead of writing.
 */
export function createLayered(params: CreateLayeredParams): CreateLayeredResult {
  const scopeKey = scopeKeyFor(params.layer, params.scope);
  if (scopeKey === null) throw new Error(`layer ${params.layer} needs its scope header`);
  const hash = contentHash(params.summary, params.context);
  const db = getDatabase();

  return tx((): CreateLayeredResult => {
    const exact = db
      .prepare("SELECT id FROM mindchunks WHERE scope_key = ? AND content_hash = ?")
      .get(scopeKey, hash) as { id: string } | undefined;
    const existingExact = exact ? getMindchunk(exact.id) : null;
    if (existingExact) {
      return { created: false, mindchunk: existingExact, duplicateOf: existingExact.id };
    }

    const near = findNearDuplicate(
      params.summary,
      params.context,
      dedupeScopeKeys(params.layer, params.scope),
    );
    if (near) return { created: false, mindchunk: near, duplicateOf: near.id };

    const id = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO mindchunks (
         id, name, content, author_agent_id, created_at, updated_at,
         layer, scope_key, project_key, session_key, confidentiality, origin,
         content_hash, status, version, change_seq, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
    ).run(
      id,
      params.summary,
      params.context,
      params.authorAgentId,
      now,
      now,
      params.layer,
      scopeKey,
      params.scope.projectKey ?? null,
      params.layer === "session" ? (params.scope.sessionKey ?? null) : null,
      params.confidentiality,
      params.origin ?? null,
      hash,
      nextChangeSeq(),
      params.layer === "session" ? now + SESSION_TTL_MS : null,
    );
    const mindchunk = getMindchunk(id);
    if (!mindchunk) throw new Error(`mindchunk ${id} vanished after insert`);
    return { created: true, mindchunk };
  });
}

/** the columns a versioned update may change */
export type MindchunkPatch = Partial<
  Pick<
    Mindchunk,
    | "layer"
    | "scope_key"
    | "project_key"
    | "session_key"
    | "status"
    | "promoted_from"
    | "promoted_at"
    | "superseded_by"
    | "expires_at"
  >
>;

const PATCHABLE = new Set<keyof MindchunkPatch>([
  "layer",
  "scope_key",
  "project_key",
  "session_key",
  "status",
  "promoted_from",
  "promoted_at",
  "superseded_by",
  "expires_at",
]);

export type UpdateResult =
  | { ok: true; mindchunk: Mindchunk }
  | { ok: false; reason: "missing" | "conflict" | "unchanged" };

/**
 * Compare-and-set update. `mutate` sees the current row and returns a patch, or null to
 * leave it alone. With `expectVersion`, a row changed since that version is a conflict.
 */
export function updateVersioned(
  id: string,
  mutate: (current: Mindchunk) => MindchunkPatch | null,
  options: { expectVersion?: number } = {},
): UpdateResult {
  const db = getDatabase();
  return tx((): UpdateResult => {
    const current = getMindchunk(id);
    if (!current) return { ok: false, reason: "missing" };
    if (options.expectVersion !== undefined && current.version !== options.expectVersion) {
      return { ok: false, reason: "conflict" };
    }
    const patch = mutate(current);
    if (!patch) return { ok: false, reason: "unchanged" };
    const keys = (Object.keys(patch) as (keyof MindchunkPatch)[]).filter((k) => PATCHABLE.has(k));
    if (keys.length === 0) return { ok: false, reason: "unchanged" };
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    db.prepare(
      `UPDATE mindchunks SET ${sets}, version = version + 1, change_seq = ?, updated_at = ?
       WHERE id = ?`,
    ).run(...keys.map((k) => patch[k] ?? null), nextChangeSeq(), Date.now(), id);
    const updated = getMindchunk(id);
    if (!updated) return { ok: false, reason: "missing" };
    return { ok: true, mindchunk: updated };
  });
}

/** remember which items a session was shown, for outcome-based usefulness */
export function recordExposures(
  mindchunkIds: readonly string[],
  who: { sessionKey: string; agentId: string; projectKey?: string },
): void {
  if (mindchunkIds.length === 0) return;
  const db = getDatabase();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO mindchunk_exposures
       (mindchunk_id, session_key, agent_id, project_key, created_at)
     SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mindchunks WHERE id = ?)`,
  );
  const now = Date.now();
  tx(() => {
    for (const id of mindchunkIds) {
      stmt.run(id, who.sessionKey, who.agentId, who.projectKey ?? null, now, id);
    }
  });
}

export function countByLayer(): Record<Layer, number> {
  const rows = getDatabase()
    .prepare(
      "SELECT layer, COUNT(*) AS n FROM mindchunks WHERE status IN ('active', 'promoting') GROUP BY layer",
    )
    .all() as { layer: Layer; n: number | bigint }[];
  const counts: Record<Layer, number> = { session: 0, project: 0, global: 0 };
  for (const row of rows) {
    if (row.layer in counts) counts[row.layer] = Number(row.n);
  }
  return counts;
}
