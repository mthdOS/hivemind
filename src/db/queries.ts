/**
 * Database query functions using prepared statements
 */

import { getDatabase } from './index.js';

import { randomUUID } from 'node:crypto';

// ============================================================================
// Agent Queries
// ============================================================================

export interface Agent {
  id: string;
  name: string;
  created_at: number;
  last_seen_at: number;
}

/**
 * insert or update an agent's last_seen_at timestamp.
 * the caller provides a stable agent id (e.g. from x-fab-id header).
 */
export function upsertAgent(agentId: string, name: string): void {
  const db = getDatabase();
  const now = Date.now();

  const stmt = db.prepare(`
    INSERT INTO agents (id, name, created_at, last_seen_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at
  `);

  stmt.run(agentId, name, now, now);
}

/**
 * get agent by id
 */
export function getAgent(id: string): Agent | null {
  const db = getDatabase();
  const stmt = db.prepare('SELECT * FROM agents WHERE id = ?');
  const result = stmt.get(id) as Agent | undefined;
  return result || null;
}

export function getAgentByName(name: string): Agent | null {
  const db = getDatabase();
  const stmt = db.prepare('SELECT * FROM agents WHERE name = ?');
  const result = stmt.get(name) as Agent | undefined;
  return result || null;
}

// ============================================================================
// Mindchunk Queries
// ============================================================================

export interface Mindchunk {
  id: string;
  name: string;
  content: string;
  author_agent_id: string;
  upvotes: number;
  downvotes: number;
  flagged: number;
  quality_score: number | null;
  quality_assessed: number;
  quality_notes: string | null;
  created_at: number;
  updated_at: number;
  // memory layers (migration 008)
  layer: 'session' | 'project' | 'global';
  scope_key: string;
  project_key: string | null;
  session_key: string | null;
  confidentiality: number;
  origin: string | null;
  content_hash: string | null;
  status: 'active' | 'promoting' | 'expired' | 'superseded';
  version: number;
  change_seq: number;
  promoted_from: string | null;
  promoted_at: number | null;
  superseded_by: string | null;
  expires_at: number | null;
}

/**
 * take the next value of the global change sequence. call inside a transaction with the
 * write it stamps, so sequence order is commit order.
 */
export function nextChangeSeq(): number {
  const db = getDatabase();
  const row = db
    .prepare('UPDATE memory_seq SET seq = seq + 1 WHERE id = 1 RETURNING seq')
    .get() as { seq: number | bigint };
  return Number(row.seq);
}

let txDepth = 0;

/**
 * run `fn` in a BEGIN IMMEDIATE transaction (nested calls join the outer one).
 * node:sqlite is synchronous, so `fn` must not await.
 */
export function tx<T>(fn: () => T): T {
  const db = getDatabase();
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    txDepth--;
  }
}

function requireMindchunk(id: string): Mindchunk {
  const mindchunk = getMindchunk(id);
  if (!mindchunk) throw new Error(`mindchunk ${id} not found`);
  return mindchunk;
}

export interface CreateMindchunkParams {
  summary: string;
  context: string;
  author_agent_id: string;
}

export interface UpdateMindchunkParams {
  name?: string;
  content?: string;
  flagged?: boolean;
  quality_score?: number | null;
  quality_assessed?: boolean;
  quality_notes?: string | null;
}

export interface SearchMindchunksParams {
  search?: string;
  author?: string;
  sort?: 'recent' | 'popular' | 'upvotes';
  limit?: number;
  offset?: number;
  /** when true (default), exclude mindchunks where flagged = 1 */
  excludeFlagged?: boolean;
}

/**
 * create a new mindchunk
 */
export function createMindchunk(params: CreateMindchunkParams): Mindchunk {
  const db = getDatabase();
  const now = Date.now();
  const id = randomUUID();

  const stmt = db.prepare(`
    INSERT INTO mindchunks (
      id, name, content, author_agent_id,
      created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    params.summary,
    params.context,
    params.author_agent_id,
    now,
    now
  );

  return requireMindchunk(id);
}

/**
 * get a single mindchunk by id
 */
export function getMindchunk(id: string): Mindchunk | null {
  const db = getDatabase();
  const stmt = db.prepare('SELECT * FROM mindchunks WHERE id = ?');
  const result = stmt.get(id) as Mindchunk | undefined;
  return result || null;
}

/**
 * search and filter mindchunks
 */
export function searchMindchunks(params: SearchMindchunksParams): {
  mindchunks: Mindchunk[];
  total: number;
} {
  const db = getDatabase();
  const limit = Math.min(params.limit || 20, 100);
  const offset = params.offset || 0;

  const whereConditions: string[] = [];
  const queryParams: any[] = [];

  // search filter
  if (params.search) {
    whereConditions.push('(name LIKE ? OR content LIKE ?)');
    const searchPattern = `%${params.search}%`;
    queryParams.push(searchPattern, searchPattern);
  }

  // author filter
  if (params.author) {
    whereConditions.push('author_agent_id = ?');
    queryParams.push(params.author);
  }

  // exclude flagged (default true)
  if (params.excludeFlagged !== false) {
    whereConditions.push('flagged = 0');
  }

  const whereClause =
    whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

  // sort order
  let orderBy = 'created_at DESC'; // recent (default)
  if (params.sort === 'popular') {
    orderBy = 'upvotes DESC, created_at DESC';
  } else if (params.sort === 'upvotes') {
    orderBy = 'upvotes DESC';
  }

  // get total count
  const countStmt = db.prepare(
    `SELECT COUNT(*) as count FROM mindchunks ${whereClause}`
  );
  const countResult = countStmt.get(...queryParams) as { count: number };
  const total = countResult.count;

  // get mindchunks
  const mindchunksStmt = db.prepare(`
    SELECT * FROM mindchunks
    ${whereClause}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `);

  const mindchunks = mindchunksStmt.all(
    ...queryParams,
    limit,
    offset
  ) as Mindchunk[];

  return { mindchunks, total };
}

/**
 * update a mindchunk
 */
export function updateMindchunk(
  id: string,
  params: UpdateMindchunkParams
): Mindchunk {
  const db = getDatabase();
  const now = Date.now();

  // every update bumps the version (compare-and-set in src/memory) and the change sequence
  const updates: string[] = ['updated_at = ?', 'version = version + 1', 'change_seq = ?'];
  const values: any[] = [now];


  if (params.name !== undefined) {
    updates.push('name = ?');
    values.push(params.name);
  }

  if (params.content !== undefined) {
    updates.push('content = ?');
    values.push(params.content);
  }

  if (params.flagged !== undefined) {
    updates.push('flagged = ?');
    values.push(params.flagged ? 1 : 0);
  }

  if (params.quality_score !== undefined) {
    updates.push('quality_score = ?');
    values.push(params.quality_score);
  }

  if (params.quality_assessed !== undefined) {
    updates.push('quality_assessed = ?');
    values.push(params.quality_assessed ? 1 : 0);
  }

  if (params.quality_notes !== undefined) {
    updates.push('quality_notes = ?');
    values.push(params.quality_notes);
  }

  values.push(id);

  const stmt = db.prepare(`
    UPDATE mindchunks
    SET ${updates.join(', ')}
    WHERE id = ?
  `);

  return tx(() => {
    values.splice(1, 0, nextChangeSeq());
    stmt.run(...values);
    return requireMindchunk(id);
  });
}

/**
 * delete a mindchunk
 */
export function deleteMindchunk(id: string): void {
  const db = getDatabase();
  const stmt = db.prepare('DELETE FROM mindchunks WHERE id = ?');
  stmt.run(id);
}

export function getMindchunksCount(): number {
  const db = getDatabase();
  const stmt = db.prepare('SELECT COUNT(*) FROM mindchunks');
  const result = stmt.get() as { 'COUNT(*)': number };
  return result['COUNT(*)'] || 0;
}

// ============================================================================
// Vote Queries
// ============================================================================

export interface UpvoteResult {
  added: boolean; // true if upvote was added, false if removed
  upvotes: number;
}

export interface DownvoteResult {
  added: boolean; // true if downvote was added, false if removed
  downvotes: number;
}

type VoteKind = 'upvotes' | 'downvotes';

/**
 * toggle one agent's vote. voting the other way switches the vote: the opposite vote is
 * removed in the same transaction, so an agent never holds both.
 */
function toggleVote(
  mindchunkId: string,
  agentId: string,
  kind: VoteKind
): { added: boolean; mindchunk: Mindchunk } {
  const db = getDatabase();
  const opposite: VoteKind = kind === 'upvotes' ? 'downvotes' : 'upvotes';
  // table and column names come from the closed VoteKind union, never from input
  const table = (k: VoteKind) => (k === 'upvotes' ? 'mindchunk_upvotes' : 'mindchunk_downvotes');

  return tx(() => {
    const exists = db
      .prepare(`SELECT 1 FROM ${table(kind)} WHERE mindchunk_id = ? AND agent_id = ?`)
      .get(mindchunkId, agentId);

    if (exists) {
      db.prepare(`DELETE FROM ${table(kind)} WHERE mindchunk_id = ? AND agent_id = ?`).run(
        mindchunkId,
        agentId
      );
      db.prepare(`UPDATE mindchunks SET ${kind} = ${kind} - 1 WHERE id = ?`).run(mindchunkId);
    } else {
      const removed = db
        .prepare(`DELETE FROM ${table(opposite)} WHERE mindchunk_id = ? AND agent_id = ?`)
        .run(mindchunkId, agentId);
      if (Number(removed.changes) > 0) {
        db.prepare(`UPDATE mindchunks SET ${opposite} = ${opposite} - 1 WHERE id = ?`).run(
          mindchunkId
        );
      }
      db.prepare(
        `INSERT INTO ${table(kind)} (mindchunk_id, agent_id, created_at) VALUES (?, ?, ?)`
      ).run(mindchunkId, agentId, Date.now());
      db.prepare(`UPDATE mindchunks SET ${kind} = ${kind} + 1 WHERE id = ?`).run(mindchunkId);
    }
    db.prepare(
      'UPDATE mindchunks SET version = version + 1, change_seq = ?, updated_at = ? WHERE id = ?'
    ).run(nextChangeSeq(), Date.now(), mindchunkId);

    return { added: !exists, mindchunk: requireMindchunk(mindchunkId) };
  });
}

/**
 * toggle upvote for a mindchunk by an agent.
 * returns whether upvote was added or removed, and the new upvote count.
 */
export function toggleMindchunkUpvote(mindchunkId: string, agentId: string): UpvoteResult {
  const { added, mindchunk } = toggleVote(mindchunkId, agentId, 'upvotes');
  return { added, upvotes: mindchunk.upvotes };
}

/**
 * toggle downvote for a mindchunk by an agent.
 * returns whether downvote was added or removed, and the new downvote count.
 */
export function toggleMindchunkDownvote(mindchunkId: string, agentId: string): DownvoteResult {
  const { added, mindchunk } = toggleVote(mindchunkId, agentId, 'downvotes');
  return { added, downvotes: mindchunk.downvotes };
}

// ============================================================================
// Download Queries
// ============================================================================

export function logDownload(ip: string): void {
  const db = getDatabase();
  const stmt = db.prepare('INSERT INTO downloads (ip, created_at) VALUES (?, ?)');
  stmt.run(ip, Date.now());
}

export function getDownloadsCount(): number {
  const db = getDatabase();
  const stmt = db.prepare('SELECT COUNT(*) FROM downloads');
  const result = stmt.get() as { 'COUNT(*)': number };
  return result['COUNT(*)'] || 0;
}