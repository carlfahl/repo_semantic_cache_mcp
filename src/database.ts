import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const CURRENT_SCHEMA_VERSION = 2;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isBusyOrLockedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|SQLITE_LOCKED|SQLITE_BUSY_SNAPSHOT|database is locked|database table is locked/i.test(
    msg
  );
}

export async function runWithBusyRetry<T>(fn: () => T, maxRetries = 5): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      if (!isBusyOrLockedError(err) || attempt >= maxRetries) throw err;
      const jitter = Math.floor(Math.random() * 25);
      const backoff = Math.min(250, 20 * 2 ** attempt) + jitter;
      attempt += 1;
      await sleepMs(backoff);
    }
  }
}

export async function initializeDatabase(dbPath: string): Promise<DatabaseSync> {
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);

  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");

    try {
      fsSync.chmodSync(dbPath, 0o600);
    } catch {
      // Some filesystems do not support POSIX permissions.
    }

    await runWithBusyRetry(() => {
      // WAL is persistent database state. Avoid a journal-mode write lock when already enabled.
      const currentJournalMode = (
        db.prepare("PRAGMA journal_mode;").get() as { journal_mode?: string } | undefined
      )?.journal_mode?.toLowerCase();
      if (currentJournalMode !== "wal") db.exec("PRAGMA journal_mode = WAL;");

      db.exec("BEGIN IMMEDIATE;");
      try {
        const version = (db.prepare("PRAGMA user_version;").get() as { user_version: number }).user_version;
        if (version > CURRENT_SCHEMA_VERSION) {
          throw new Error(
            `Cache database schema version ${version} is newer than supported version ${CURRENT_SCHEMA_VERSION}; upgrade the semantic cache application.`
          );
        }
        if (version === 0) migrateToSchemaV1(db);
        if (version < 2) migrateToSchemaV2(db);
        db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
        db.exec("COMMIT;");
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure if the transaction already aborted.
        }
        throw err;
      }
    });

    if (!fsSync.existsSync(dbPath)) {
      throw new Error(`Cache database was not created: ${dbPath}`);
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function migrateToSchemaV2(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE cache_statistics (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      reads INTEGER NOT NULL DEFAULT 0,
      exact_hits INTEGER NOT NULL DEFAULT 0,
      semantic_hits INTEGER NOT NULL DEFAULT 0,
      misses INTEGER NOT NULL DEFAULT 0,
      read_errors INTEGER NOT NULL DEFAULT 0,
      write_inserts INTEGER NOT NULL DEFAULT 0,
      write_updates INTEGER NOT NULL DEFAULT 0,
      false_positives INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO cache_statistics(id) VALUES (1);
    CREATE TABLE cache_feedback (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      feedback_type TEXT NOT NULL CHECK(feedback_type = 'false_positive'),
      reason TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_cache_feedback_entry ON cache_feedback(entry_id);
  `);
}

function migrateToSchemaV1(db: DatabaseSync): void {
  const hasEntries = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='cache_entries'"
  ).get();
  if (hasEntries) {
    const columns = new Set(
      (db.prepare("PRAGMA table_info(cache_entries)").all() as Array<{ name: string }>).map(
        (column) => column.name
      )
    );
    const required = [
      "id", "prompt_hash", "prompt_text", "answer_text", "category", "evidence_type",
      "source_tag", "validity_scope", "git_branch", "worktree_git_dir", "embedding_blob",
      "embedding_model", "embedding_dimensions", "created_at", "updated_at", "expires_at",
    ];
    const missing = required.filter((column) => !columns.has(column));
    if (missing.length) {
      throw new Error(`Cannot safely migrate cache_entries; missing columns: ${missing.join(", ")}`);
    }
    if (!columns.has("last_accessed_at")) {
      db.exec("ALTER TABLE cache_entries ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;");
    }

    db.exec(`
      CREATE TEMP TABLE migration_entry_map AS
      WITH normalized AS (
        SELECT id,
          CASE WHEN validity_scope IN ('repository','external') THEN '' ELSE COALESCE(git_branch,'') END AS git_branch,
          CASE WHEN validity_scope = 'worktree' THEN COALESCE(worktree_git_dir,'') ELSE '' END AS worktree_git_dir,
          ROW_NUMBER() OVER (PARTITION BY prompt_hash, category, COALESCE(source_tag,''), validity_scope,
            CASE WHEN validity_scope IN ('repository','external') THEN '' ELSE COALESCE(git_branch,'') END,
            CASE WHEN validity_scope = 'worktree' THEN COALESCE(worktree_git_dir,'') ELSE '' END
            ORDER BY updated_at DESC, id ASC) AS rn,
          COUNT(*) OVER (PARTITION BY prompt_hash, category, COALESCE(source_tag,''), validity_scope,
            CASE WHEN validity_scope IN ('repository','external') THEN '' ELSE COALESCE(git_branch,'') END,
            CASE WHEN validity_scope = 'worktree' THEN COALESCE(worktree_git_dir,'') ELSE '' END) AS copies
        FROM cache_entries
      ) SELECT id, git_branch, worktree_git_dir, rn, copies FROM normalized;
    `);

    const duplicates = (
      db.prepare("SELECT COUNT(*) AS count FROM migration_entry_map WHERE rn > 1").get() as { count: number }
    ).count;
    if (duplicates) {
      console.error(
        `[semantic-cache] Consolidating ${duplicates} duplicate logical cache entries (newest updated_at, then lowest id wins).`
      );
    }

    const invalidScope = db.prepare(
      "SELECT id, validity_scope FROM cache_entries WHERE validity_scope IS NULL OR validity_scope NOT IN ('repository','branch','worktree','external') LIMIT 1"
    ).get() as { id: string; validity_scope: string } | undefined;
    if (invalidScope) {
      throw new Error(
        `Cannot safely migrate cache entry ${invalidScope.id}: invalid validity_scope '${invalidScope.validity_scope}'. Database preserved; review the row and retry.`
      );
    }

    const conflicts = (
      db.prepare(`SELECT COUNT(*) AS count FROM (
        SELECT prompt_hash,category,COALESCE(source_tag,''),validity_scope,
          CASE WHEN validity_scope IN ('repository','external') THEN '' ELSE COALESCE(git_branch,'') END,
          CASE WHEN validity_scope='worktree' THEN COALESCE(worktree_git_dir,'') ELSE '' END
        FROM cache_entries GROUP BY 1,2,3,4,5,6 HAVING COUNT(DISTINCT answer_text)>1
      )`).get() as { count: number }
    ).count;
    if (conflicts) {
      console.error(
        `[semantic-cache] ${conflicts} duplicate logical key group(s) had different answers; kept the most recently updated row. Review if needed.`
      );
    }

    const hasDeps = Boolean(db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='entry_file_deps'"
    ).get());
    if (hasDeps) db.exec("ALTER TABLE entry_file_deps RENAME TO entry_file_deps_v0;");
    db.exec("ALTER TABLE cache_entries RENAME TO cache_entries_v0;");
    db.exec(`DROP INDEX IF EXISTS idx_cache_entries_logical_unique;
      DROP INDEX IF EXISTS idx_cache_entries_lookup;
      DROP INDEX IF EXISTS idx_cache_entries_model;
      DROP INDEX IF EXISTS idx_entry_file_deps_path;
      DROP INDEX IF EXISTS idx_cache_entries_expires_at;`);
    if (!hasDeps) {
      db.exec("CREATE TEMP TABLE entry_file_deps_v0(entry_id TEXT, file_path TEXT, sha256 TEXT);");
    }
  }

  createSchemaV1Tables(db);
  if (hasEntries) {
    const columns = new Set(
      (db.prepare("PRAGMA table_info(cache_entries_v0)").all() as Array<{ name: string }>).map(
        (column) => column.name
      )
    );
    const access = columns.has("last_accessed_at") ? "COALESCE(last_accessed_at,0)" : "0";
    db.exec(`
      INSERT INTO cache_entries (
        id,prompt_hash,prompt_text,answer_text,category,evidence_type,source_tag,validity_scope,
        git_branch,worktree_git_dir,embedding_blob,embedding_model,embedding_dimensions,created_at,
        updated_at,last_accessed_at,expires_at
      ) SELECT old.id,old.prompt_hash,old.prompt_text,old.answer_text,old.category,old.evidence_type,old.source_tag,
        old.validity_scope,map.git_branch,map.worktree_git_dir,old.embedding_blob,old.embedding_model,
        old.embedding_dimensions,old.created_at,old.updated_at,${access},old.expires_at
      FROM cache_entries_v0 old JOIN migration_entry_map map ON map.id=old.id
      WHERE map.rn=1 AND old.validity_scope IN ('repository','branch','worktree','external');
      INSERT OR IGNORE INTO entry_file_deps(entry_id,file_path,sha256)
      SELECT map.id,dep.file_path,dep.sha256 FROM entry_file_deps_v0 dep
      JOIN migration_entry_map map ON map.id=dep.entry_id AND map.rn=1;
      DROP TABLE entry_file_deps_v0;
      DROP TABLE cache_entries_v0;
      DROP TABLE migration_entry_map;
    `);
  }
}

function createSchemaV1Tables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE cache_entries (
      id TEXT PRIMARY KEY,
      prompt_hash TEXT NOT NULL,
      prompt_text TEXT NOT NULL,
      answer_text TEXT NOT NULL,
      category TEXT NOT NULL,
      evidence_type TEXT NOT NULL,
      source_tag TEXT,
      source_key TEXT GENERATED ALWAYS AS (COALESCE(source_tag, '')) STORED,
      validity_scope TEXT NOT NULL CHECK(validity_scope IN ('repository','branch','worktree','external')),
      git_branch TEXT NOT NULL,
      worktree_git_dir TEXT NOT NULL,
      embedding_blob BLOB NOT NULL,
      embedding_model TEXT NOT NULL,
      embedding_dimensions INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      CHECK ((validity_scope IN ('repository','external') AND git_branch='' AND worktree_git_dir='') OR
             (validity_scope='branch' AND git_branch<>'' AND worktree_git_dir='') OR
             (validity_scope='worktree' AND git_branch<>'' AND worktree_git_dir<>''))
    );

    CREATE UNIQUE INDEX idx_cache_entries_logical_unique
      ON cache_entries(prompt_hash,category,source_key,validity_scope,git_branch,worktree_git_dir);

    CREATE TABLE entry_file_deps (
      entry_id TEXT NOT NULL REFERENCES cache_entries(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      PRIMARY KEY (entry_id, file_path)
    );

    CREATE INDEX idx_cache_entries_lookup ON cache_entries(category, prompt_hash, validity_scope);
    CREATE INDEX idx_cache_entries_model ON cache_entries(category, embedding_model, embedding_dimensions);
    CREATE INDEX idx_entry_file_deps_path ON entry_file_deps(file_path);
    CREATE INDEX idx_cache_entries_expires_at ON cache_entries(expires_at);
  `);
}
