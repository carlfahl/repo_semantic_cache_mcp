import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

const entrypoint = path.resolve("dist/index.js");

function initializeDatabase(dbPath: string): void {
  const result = spawnSync(process.execPath, [entrypoint, "--invalidate-files-stdin"], {
    cwd: process.cwd(),
    env: { ...process.env, CACHE_DB_PATH: dbPath, REPO_ROOT: process.cwd() },
    input: "",
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

type EntryValues = Record<string, string | number | null | Uint8Array>;

function makeEntry(overrides: EntryValues = {}): EntryValues {
  return {
    id: crypto.randomUUID(),
    prompt_hash: "hash",
    prompt_text: "prompt",
    answer_text: "answer",
    category: "architecture",
    evidence_type: "source_verified",
    source_tag: null,
    validity_scope: "repository",
    git_branch: "",
    worktree_git_dir: "",
    embedding_blob: Buffer.from([1, 2, 3]),
    embedding_model: "test-model",
    embedding_dimensions: 1,
    created_at: 1,
    updated_at: 1,
    last_accessed_at: 0,
    expires_at: null,
    ...overrides,
  };
}

function insertEntry(db: DatabaseSync, values: EntryValues): void {
  db.prepare(`INSERT INTO cache_entries (
    id,prompt_hash,prompt_text,answer_text,category,evidence_type,source_tag,validity_scope,
    git_branch,worktree_git_dir,embedding_blob,embedding_model,embedding_dimensions,
    created_at,updated_at,last_accessed_at,expires_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    values.id, values.prompt_hash, values.prompt_text, values.answer_text,
    values.category, values.evidence_type, values.source_tag, values.validity_scope,
    values.git_branch, values.worktree_git_dir, values.embedding_blob,
    values.embedding_model, values.embedding_dimensions, values.created_at,
    values.updated_at, values.last_accessed_at, values.expires_at
  );
}

describe("SQLite schema and migrations", () => {
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-cache-sqlite-"));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("enforces all four scope identities and non-null logical keys", () => {
    const dbPath = path.join(tempDir, "constraints.sqlite");
    initializeDatabase(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const scopes = [
        makeEntry({ validity_scope: "repository" }),
        makeEntry({ validity_scope: "branch", git_branch: "main" }),
        makeEntry({ validity_scope: "worktree", git_branch: "main", worktree_git_dir: "/repo/.git/worktrees/main" }),
        makeEntry({ validity_scope: "external", source_tag: "api:v1" }),
      ];
      for (const row of scopes) insertEntry(db, row);

      // Scope is part of identity, so the same tag and prompt may exist in both scopes.
      insertEntry(db, makeEntry({ validity_scope: "repository", source_tag: "api:v1" }));
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM cache_entries").get() as {count:number}).count, 5);

      const invalid = [
        makeEntry({ validity_scope: "repository", git_branch: "main" }),
        makeEntry({ validity_scope: "branch", git_branch: "" }),
        makeEntry({ validity_scope: "branch", git_branch: "main", worktree_git_dir: "/repo/.git/worktrees/main" }),
        makeEntry({ validity_scope: "worktree", git_branch: "main", worktree_git_dir: "" }),
        makeEntry({ validity_scope: "unknown" }),
        makeEntry({ prompt_hash: null }),
        makeEntry({ category: null }),
        makeEntry({ validity_scope: null }),
        makeEntry({ git_branch: null }),
        makeEntry({ worktree_git_dir: null }),
      ];
      for (const row of invalid) {
        assert.throws(() => insertEntry(db, row));
      }
    } finally {
      db.close();
    }
  });

  it("uses generated source keys for NULL tags and keeps categories and tags isolated", () => {
    const dbPath = path.join(tempDir, "source-keys.sqlite");
    initializeDatabase(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      insertEntry(db, makeEntry());
      assert.equal((db.prepare("SELECT source_key FROM cache_entries").get() as {source_key:string}).source_key, "");
      assert.throws(() => insertEntry(db, makeEntry()), /UNIQUE constraint failed/);
      insertEntry(db, makeEntry({ category: "workflow" }));
      insertEntry(db, makeEntry({ source_tag: "sdk:v1" }));
      insertEntry(db, makeEntry({ source_tag: "sdk:v2" }));
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM cache_entries").get() as {count:number}).count, 4);
    } finally {
      db.close();
    }
  });

  it("uses WAL, waits on a busy writer, and enforces cascading foreign keys", async () => {
    const dbPath = path.join(tempDir, "initialization-settings.sqlite");
    initializeDatabase(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      assert.equal((db.prepare("PRAGMA journal_mode").get() as {journal_mode:string}).journal_mode, "wal");
      const entry = makeEntry();
      insertEntry(db, entry);
      db.prepare("INSERT INTO entry_file_deps(entry_id,file_path,sha256) VALUES(?,?,?)").run(
        entry.id, "README.md", "digest"
      );

      // A second initializer must wait for the existing writer and continue within busy_timeout.
      db.exec("BEGIN IMMEDIATE");
      const child = spawn(process.execPath, [entrypoint, "--invalidate-files-stdin"], {
        cwd: process.cwd(),
        env: { ...process.env, CACHE_DB_PATH: dbPath, REPO_ROOT: process.cwd() },
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const exit = new Promise<number>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolve(code) : reject(new Error(stderr)));
      });
      child.stdin.end();
      await new Promise((resolve) => setTimeout(resolve, 250));
      db.exec("COMMIT");
      assert.equal(await exit, 0);

      const invalidation = spawnSync(process.execPath, [entrypoint, "--invalidate-files", "README.md"], {
        cwd: process.cwd(), env: { ...process.env, CACHE_DB_PATH: dbPath, REPO_ROOT: process.cwd() }, encoding: "utf8",
      });
      assert.equal(invalidation.status, 0, invalidation.stderr);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM entry_file_deps").get() as {count:number}).count, 0);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM cache_entries").get() as {count:number}).count, 0);
    } finally {
      try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
      db.close();
    }
  });

  it("rolls back an unsafe migration and rejects a newer schema version", () => {
    const malformedPath = path.join(tempDir, "malformed.sqlite");
    const malformed = new DatabaseSync(malformedPath);
    malformed.exec("CREATE TABLE cache_entries (id TEXT PRIMARY KEY);");
    malformed.close();
    const failedMigration = spawnSync(process.execPath, [entrypoint, "--invalidate-files-stdin"], {
      cwd: process.cwd(), env: { ...process.env, CACHE_DB_PATH: malformedPath }, input: "", encoding: "utf8",
    });
    assert.notEqual(failedMigration.status, 0);
    assert.match(failedMigration.stderr, /Cannot safely migrate cache_entries; missing columns/);
    const afterFailure = new DatabaseSync(malformedPath);
    assert.equal((afterFailure.prepare("PRAGMA user_version").get() as {user_version:number}).user_version, 0);
    assert.deepEqual(afterFailure.prepare("PRAGMA table_info(cache_entries)").all().map((row) => (row as {name:string}).name), ["id"]);
    afterFailure.close();

    const newerPath = path.join(tempDir, "newer.sqlite");
    const newer = new DatabaseSync(newerPath);
    newer.exec("PRAGMA user_version = 2;");
    newer.close();
    const rejected = spawnSync(process.execPath, [entrypoint, "--invalidate-files-stdin"], {
      cwd: process.cwd(), env: { ...process.env, CACHE_DB_PATH: newerPath }, input: "", encoding: "utf8",
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /schema version 2 is newer than supported version 1/);
    const unchanged = new DatabaseSync(newerPath);
    assert.equal((unchanged.prepare("PRAGMA user_version").get() as {user_version:number}).user_version, 2);
    assert.equal((unchanged.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table'").get() as {count:number}).count, 0);
    unchanged.close();
  });

  it("serializes concurrent first-time initialization across processes", async () => {
    const dbPath = path.join(tempDir, "concurrent-init.sqlite");
    const results = await Promise.all(Array.from({ length: 4 }, () => new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [entrypoint, "--invalidate-files-stdin"], {
        cwd: process.cwd(),
        env: { ...process.env, CACHE_DB_PATH: dbPath, REPO_ROOT: process.cwd() },
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve(code) : reject(new Error(stderr)));
      child.stdin.end();
    })));
    assert.deepEqual(results, [0, 0, 0, 0]);

    const db = new DatabaseSync(dbPath);
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as {user_version:number}).user_version, 1);
      assert.equal((db.prepare("PRAGMA integrity_check").get() as {integrity_check:string}).integrity_check, "ok");
    } finally {
      db.close();
    }
  });
});
