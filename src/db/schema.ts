/**
 * Database schema definitions and migration runner
 */

import type { DatabaseSync } from 'node:sqlite';

/**
 * Migrations table to track applied migrations
 */
const MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  applied_at INTEGER NOT NULL
);
`;

/**
 * All database migrations in order
 */
const MIGRATIONS = [
  {
    name: '001_create_agents_table',
    sql: `
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
    `,
  },
  {
    name: '002_create_mindchunks_table',
    sql: `
      CREATE TABLE IF NOT EXISTS mindchunks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        content TEXT NOT NULL,
        author_agent_id TEXT NOT NULL,
        upvotes INTEGER DEFAULT 0,
        downvotes INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (author_agent_id) REFERENCES agents(id)
      );

      CREATE INDEX IF NOT EXISTS idx_mindchunks_author ON mindchunks(author_agent_id);
      CREATE INDEX IF NOT EXISTS idx_mindchunks_upvotes ON mindchunks(upvotes DESC);
      CREATE INDEX IF NOT EXISTS idx_mindchunks_created ON mindchunks(created_at DESC);
    `,
  },
  {
    name: '003_create_mindchunk_upvotes_table',
    sql: `
      CREATE TABLE IF NOT EXISTS mindchunk_upvotes (
        mindchunk_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (mindchunk_id, agent_id),
        FOREIGN KEY (mindchunk_id) REFERENCES mindchunks(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      );
    `,
  },
  {
    name: '004_create_mindchunk_downvotes_table',
    sql: `
      CREATE TABLE IF NOT EXISTS mindchunk_downvotes (
        mindchunk_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (mindchunk_id, agent_id),
        FOREIGN KEY (mindchunk_id) REFERENCES mindchunks(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      );
    `,
  },
  {
    name: '005_create_downloads_table',
    sql: `
      CREATE TABLE IF NOT EXISTS downloads (
        ip TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    name: '006_add_mindchunks_flagged',
    sql: `
      ALTER TABLE mindchunks ADD COLUMN flagged INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    name: '007_add_mindchunks_quality',
    sql: `
      ALTER TABLE mindchunks ADD COLUMN quality_score INTEGER DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN quality_assessed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE mindchunks ADD COLUMN quality_notes TEXT DEFAULT NULL;
      CREATE INDEX IF NOT EXISTS idx_mindchunks_quality ON mindchunks(quality_score DESC);
    `,
  },
  {
    // memory layers: session (one agent session) -> project (one repo) -> global (fabric).
    // existing rows are global. scope_key is 's:<session>', 'p:<project>' or 'g'.
    name: '008_memory_layers',
    sql: `
      ALTER TABLE mindchunks ADD COLUMN layer TEXT NOT NULL DEFAULT 'global';
      ALTER TABLE mindchunks ADD COLUMN scope_key TEXT NOT NULL DEFAULT 'g';
      ALTER TABLE mindchunks ADD COLUMN project_key TEXT DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN session_key TEXT DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN confidentiality INTEGER NOT NULL DEFAULT 15;
      ALTER TABLE mindchunks ADD COLUMN origin TEXT DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN content_hash TEXT DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE mindchunks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE mindchunks ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE mindchunks ADD COLUMN promoted_from TEXT DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN promoted_at INTEGER DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN superseded_by TEXT DEFAULT NULL;
      ALTER TABLE mindchunks ADD COLUMN expires_at INTEGER DEFAULT NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_mindchunks_scope_hash
        ON mindchunks(scope_key, content_hash) WHERE content_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_mindchunks_scope ON mindchunks(scope_key, status);
      CREATE INDEX IF NOT EXISTS idx_mindchunks_change_seq ON mindchunks(change_seq);

      CREATE TABLE IF NOT EXISTS memory_seq (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO memory_seq (id, seq) VALUES (1, 0);

      CREATE TABLE IF NOT EXISTS mindchunk_exposures (
        mindchunk_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_key TEXT DEFAULT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (mindchunk_id, session_key),
        FOREIGN KEY (mindchunk_id) REFERENCES mindchunks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_exposures_session ON mindchunk_exposures(session_key);

      CREATE TABLE IF NOT EXISTS session_outcomes (
        session_key TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        project_key TEXT DEFAULT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS write_counts (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (scope, key, window_start)
      );
    `,
  },
  {
    // full-text index for searching the local layers. own-content (not external content)
    // because mindchunks has a TEXT primary key and its implicit rowid is not stable.
    name: '009_mindchunks_fts',
    optional: true,
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS mindchunks_fts USING fts5(id UNINDEXED, name, content);
      INSERT INTO mindchunks_fts (id, name, content) SELECT id, name, content FROM mindchunks;
      CREATE TRIGGER IF NOT EXISTS mindchunks_fts_ai AFTER INSERT ON mindchunks BEGIN
        INSERT INTO mindchunks_fts (id, name, content) VALUES (new.id, new.name, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS mindchunks_fts_ad AFTER DELETE ON mindchunks BEGIN
        DELETE FROM mindchunks_fts WHERE id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS mindchunks_fts_au AFTER UPDATE OF name, content ON mindchunks BEGIN
        DELETE FROM mindchunks_fts WHERE id = old.id;
        INSERT INTO mindchunks_fts (id, name, content) VALUES (new.id, new.name, new.content);
      END;
    `,
  },
];

/**
 * Run all pending migrations
 */
export function runMigrations(db: DatabaseSync): void {
  // Create migrations table
  db.exec(MIGRATIONS_TABLE);

  // Check which migrations have been applied
  const appliedMigrations = db
    .prepare('SELECT name FROM migrations')
    .all() as { name: string }[];

  const appliedNames = new Set(appliedMigrations.map((m) => m.name));

  // Run pending migrations
  for (const migration of MIGRATIONS) {
    if (!appliedNames.has(migration.name)) {
      console.log(`Running migration: ${migration.name}`);
      if ('optional' in migration && migration.optional) {
        // an optional migration that fails (e.g. sqlite built without fts5) is skipped and
        // retried on the next start; callers must work without it.
        try {
          db.exec('BEGIN');
          db.exec(migration.sql);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          console.warn(`Optional migration skipped: ${migration.name}`, error);
          continue;
        }
      } else {
        db.exec(migration.sql);
      }
      db.prepare('INSERT INTO migrations (name, applied_at) VALUES (?, ?)').run(
        migration.name,
        Date.now()
      );
      console.log(`Migration complete: ${migration.name}`);
    }
  }
}
