import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function parseToolJson<T>(result: unknown): T {
  const res = result as { content?: Array<{ type: string; text: string }> };
  const text = res.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as T;
}

function startMockOllamaServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { input?: string };
        const text = (parsed.input ?? "").toLowerCase().trim();

        const canonical = text.includes("token")
          ? "canonical-token-verification"
          : text;

        const digest = crypto.createHash("sha256").update(canonical).digest();
        const raw = Array.from({ length: 8 }, (_, i) => {
          const byte = digest[i];
          const nudge = ((text.length % 7) - 3) * 0.002 * (i === 0 ? 1 : -0.5);
          return byte / 127.5 - 1 + nudge;
        });
        const norm = Math.hypot(...raw) || 1;
        const vec = raw.map((x) => x / norm);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ embeddings: [vec] }));
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/api/embed`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function withMcpClient(
  cwd: string,
  envOverrides: Record<string, string>,
  fn: (client: Client) => Promise<void>
): Promise<void> {
  const entryPath = path.resolve("dist/index.js");
  const env: Record<string, string> = Object.fromEntries(
    Object.entries({ ...process.env, ...envOverrides }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath],
    cwd,
    env,
    stderr: "pipe",
  });

  const client = new Client({
    name: "adversarial-test-client",
    version: "1.0.0",
  });
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

describe("repo-semantic-cache adversarial suite (Option 1)", () => {
  let ollama: { url: string; close: () => Promise<void> };
  let tmpBase: string;
  let mainRepo: string;
  let featureWorktree: string;
  let detachedWorktree: string;
  let dbPath: string;

  before(async () => {
    ollama = await startMockOllamaServer();
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "sem-cache-opt1-"));
    mainRepo = path.join(tmpBase, "main");
    fs.mkdirSync(path.join(mainRepo, "src"), { recursive: true });

    fs.writeFileSync(
      path.join(mainRepo, "src/auth.ts"),
      "export function verifyToken(t: string) { return t === 'ok'; }\n"
    );
    fs.writeFileSync(path.join(mainRepo, "src/temp.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# Test Repo\n");

    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.email", "test@example.com"]);
    git(mainRepo, ["config", "user.name", "Test User"]);
    git(mainRepo, ["add", "."]);
    git(mainRepo, ["commit", "-m", "initial commit"]);

    const commonDir = path.resolve(
      mainRepo,
      git(mainRepo, ["rev-parse", "--git-common-dir"])
    );
    dbPath = path.join(commonDir, "semantic-cache.sqlite");

    featureWorktree = path.join(tmpBase, "wt-feature");
    git(mainRepo, ["worktree", "add", "-b", "feature/test", featureWorktree]);

    const headSha = git(mainRepo, ["rev-parse", "HEAD"]);
    detachedWorktree = path.join(tmpBase, "wt-detached");
    git(mainRepo, ["worktree", "add", "--detach", detachedWorktree, headSha]);
  });

  after(async () => {
    await ollama.close();
    try {
      git(mainRepo, ["worktree", "remove", "--force", featureWorktree]);
    } catch {}
    try {
      git(mainRepo, ["worktree", "remove", "--force", detachedWorktree]);
    } catch {}
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("migrates the production schema, normalizes scope keys, and consolidates duplicates", async () => {
    const migrationPath = path.join(tmpBase, "legacy-cache.sqlite");
    const legacy = new DatabaseSync(migrationPath);
    legacy.exec(`
      CREATE TABLE cache_entries (
        id TEXT PRIMARY KEY, prompt_hash TEXT NOT NULL, prompt_text TEXT NOT NULL,
        answer_text TEXT NOT NULL, category TEXT NOT NULL, evidence_type TEXT NOT NULL,
        source_tag TEXT, source_key TEXT GENERATED ALWAYS AS (COALESCE(source_tag,'')) STORED,
        validity_scope TEXT NOT NULL, git_branch TEXT, worktree_git_dir TEXT,
        embedding_blob BLOB NOT NULL, embedding_model TEXT NOT NULL,
        embedding_dimensions INTEGER NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, expires_at INTEGER
      );
      CREATE UNIQUE INDEX idx_cache_entries_logical_unique ON cache_entries(
        prompt_hash,category,source_key,validity_scope,git_branch,worktree_git_dir
      );
      CREATE TABLE entry_file_deps (
        entry_id TEXT NOT NULL REFERENCES cache_entries(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(entry_id,file_path)
      );
      INSERT INTO cache_entries (
        id,prompt_hash,prompt_text,answer_text,category,evidence_type,source_tag,validity_scope,
        git_branch,worktree_git_dir,embedding_blob,embedding_model,embedding_dimensions,created_at,updated_at,expires_at
      ) VALUES
        ('old','hash','prompt','older answer','architecture','source_verified',NULL,
         'repository',NULL,NULL,X'010203','test-model',1,10,20,NULL),
        ('winner','hash','prompt','newest answer','architecture','source_verified',NULL,
         'repository',NULL,NULL,X'040506','test-model',1,11,30,NULL);
      INSERT INTO entry_file_deps VALUES('old','old.ts','old-hash');
      INSERT INTO entry_file_deps VALUES('winner','winner.ts','winner-hash');
    `);
    legacy.close();

    execFileSync(process.execPath, [path.resolve("dist/index.js"), "--invalidate-files-stdin"], {
      cwd: mainRepo,
      env: {
        ...process.env,
        REPO_ROOT: mainRepo,
        CACHE_DB_PATH: migrationPath,
        EMBEDDING_URL: ollama.url,
      },
      input: "",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const migrated = new DatabaseSync(migrationPath);
    try {
      const rows = migrated.prepare("SELECT id,answer_text,created_at,updated_at,git_branch,worktree_git_dir,embedding_blob FROM cache_entries").all() as Array<Record<string, unknown>>;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, "winner");
      assert.equal(rows[0].answer_text, "newest answer");
      assert.equal(rows[0].created_at, 11);
      assert.equal(rows[0].updated_at, 30);
      assert.equal(rows[0].git_branch, "");
      assert.equal(rows[0].worktree_git_dir, "");
      assert.deepEqual(Array.from(rows[0].embedding_blob as Uint8Array), [4, 5, 6]);
      const preservedDeps = migrated.prepare("SELECT file_path,sha256 FROM entry_file_deps").all() as Array<{file_path:string;sha256:string}>;
      assert.deepEqual(preservedDeps.map((dep) => [dep.file_path, dep.sha256]), [
        ["winner.ts", "winner-hash"],
      ]);
      assert.equal((migrated.prepare("PRAGMA user_version").get() as {user_version:number}).user_version, 2);
      assert.throws(() => migrated.prepare(`INSERT INTO cache_entries (
        id,prompt_hash,prompt_text,answer_text,category,evidence_type,validity_scope,git_branch,worktree_git_dir,
        embedding_blob,embedding_model,embedding_dimensions,created_at,updated_at
      ) VALUES ('bad','bad','p','a','error','source_verified','branch','','',X'00','m',1,1,1)`).run(), /CHECK constraint failed/);
    } finally {
      migrated.close();
    }
  });

  it("misses when a cited file is deleted", async () => {
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(mainRepo, env, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "What does src/temp.ts export?",
          answer: "Exports constant x = 1.",
          category: "architecture",
          evidence_type: "source_verified",
          validity_scope: "repository",
          cited_files: ["src/temp.ts"],
        },
      });

      const hit = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "What does src/temp.ts export?",
            category: "architecture",
          },
        })
      );
      assert.equal(hit.hit, true);

      fs.unlinkSync(path.join(mainRepo, "src/temp.ts"));

      const miss = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "What does src/temp.ts export?",
            category: "architecture",
          },
        })
      );
      assert.equal(miss.hit, false);
    });
  });

  it("upserts the same logical entry while preserving creation time", async () => {
    const upsertPath = path.join(tmpBase, "upsert-cache.sqlite");
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: upsertPath,
      EMBEDDING_URL: ollama.url,
    };
    await withMcpClient(mainRepo, env, async (client) => {
      const args = {
        question: "Does the repeated cache store update the same row?",
        category: "workflow",
        evidence_type: "source_verified",
        validity_scope: "repository",
        cited_files: ["README.md"],
      };
      await client.callTool({
        name: "store_semantic_cache",
        arguments: { ...args, answer: "First verified answer." },
      });
      const firstDb = new DatabaseSync(upsertPath, { readOnly: true });
      const first = firstDb.prepare("SELECT id,created_at,updated_at FROM cache_entries").get() as {
        id: string; created_at: number; updated_at: number;
      };
      firstDb.close();

      await new Promise((resolve) => setTimeout(resolve, 1100));
      await client.callTool({
        name: "store_semantic_cache",
        arguments: { ...args, answer: "Replacement verified answer." },
      });
      const db = new DatabaseSync(upsertPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT id,answer_text,created_at,updated_at FROM cache_entries").all() as Array<{
          id: string; answer_text: string; created_at: number; updated_at: number;
        }>;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, first.id);
        assert.equal(rows[0].answer_text, "Replacement verified answer.");
        assert.equal(rows[0].created_at, first.created_at);
        assert.ok(rows[0].updated_at > first.updated_at);
      } finally {
        db.close();
      }
    });
  });

  it("rejects polarity/negation flips and mismatched identifiers/versions", async () => {
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
      SIMILARITY_THRESHOLD: "0.80",
    };

    await withMcpClient(mainRepo, env, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "How to enable token v1 validation in auth?",
          answer: "Enable strict v1 token checks.",
          category: "architecture",
          evidence_type: "source_verified",
          validity_scope: "repository",
          cited_files: ["src/auth.ts"],
        },
      });

      const polarityMiss = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "How to disable token v1 validation in auth?",
            category: "architecture",
          },
        })
      );
      assert.equal(polarityMiss.hit, false);

      const versionMiss = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "How to enable token v2 validation in auth?",
            category: "architecture",
          },
        })
      );
      assert.equal(versionMiss.hit, false);
    });
  });

  it("keeps negated prompts, HTTP acronyms, and dotted paths distinct", async () => {
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
      SIMILARITY_THRESHOLD: "0.80",
    };

    await withMcpClient(mainRepo, env, async (client) => {
      const cases = [
        ["Why don't GET requests use JWT in src/auth.ts?", "Why do GET requests use JWT in src/auth.ts?"],
        ["Why can't POST requests use WAL in src/auth.ts?", "Why can POST requests use WAL in src/auth.ts?"],
        ["Why isn't GET enabled in src/auth.ts?", "Why is GET enabled in src/auth.ts?"],
        ["Does GET use JWT in src/auth.ts?", "Does GET use JWT in src/session.ts?"],
        ["Does POST use WAL in src/auth.ts?", "Does PUT use WAL in src/auth.ts?"],
      ];

      for (const [question, changedQuestion] of cases) {
        await client.callTool({
          name: "store_semantic_cache",
          arguments: {
            question,
            answer: "Stored answer.",
            category: "architecture",
            evidence_type: "source_verified",
            validity_scope: "repository",
            cited_files: ["src/auth.ts"],
          },
        });

        const result = parseToolJson<{ hit: boolean }>(
          await client.callTool({
            name: "query_semantic_cache",
            arguments: { question: changedQuestion, category: "architecture" },
          })
        );
        assert.equal(result.hit, false, `${changedQuestion} must not match ${question}`);
      }
    });
  });

  it("handles detached worktree, git cherry-pick, git reset, and stash pop cleanly", async () => {
    const envDetached = {
      REPO_ROOT: detachedWorktree,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(detachedWorktree, envDetached, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "Detached worktree note on README",
          answer: "Scoped to this worktree only.",
          category: "workflow",
          evidence_type: "source_verified",
          validity_scope: "worktree",
          cited_files: ["README.md"],
        },
      });

      const detachedHit = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "Detached worktree note on README",
            category: "workflow",
          },
        })
      );
      assert.equal(detachedHit.hit, true);
    });

    const envFeature = {
      REPO_ROOT: featureWorktree,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };
    await withMcpClient(featureWorktree, envFeature, async (client) => {
      const otherWtMiss = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "Detached worktree note on README",
            category: "workflow",
          },
        })
      );
      assert.equal(otherWtMiss.hit, false);
    });

    const baseSha = git(featureWorktree, ["rev-parse", "HEAD"]);
    fs.writeFileSync(
      path.join(featureWorktree, "src/auth.ts"),
      "export function verifyToken(t: string) { return t.startsWith('v2_'); }\n"
    );
    git(featureWorktree, ["add", "src/auth.ts"]);
    git(featureWorktree, ["commit", "-m", "feat: v2 token prefix"]);
    const pickedSha = git(featureWorktree, ["rev-parse", "HEAD"]);

    git(featureWorktree, ["reset", "--hard", baseSha]);
    git(featureWorktree, ["cherry-pick", pickedSha]);

    fs.writeFileSync(
      path.join(featureWorktree, "src/auth.ts"),
      "export function verifyToken(t: string) { return false; }\n"
    );
    git(featureWorktree, ["stash", "push", "-m", "wip-auth"]);
    git(featureWorktree, ["stash", "pop"]);

    await withMcpClient(featureWorktree, envFeature, async (client) => {
      const missAfterStashPop = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "How to enable token v1 validation in auth?",
            category: "architecture",
          },
        })
      );
      assert.equal(missAfterStashPop.hit, false);
    });
  });

  it("handles concurrent stores/queries/maintenance and passes SQLite integrity checks", async () => {
    const entryJs = path.resolve("dist/index.js");
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    const cliProcesses = Array.from({ length: 5 }, (_, idx) => {
      return new Promise<number>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [entryJs, "--invalidate-files", idx % 2 === 0 ? "src/auth.ts" : "README.md"],
          {
            cwd: mainRepo,
            env: { ...process.env, ...env },
            stdio: ["ignore", "pipe", "pipe"],
          }
        );
        child.on("error", reject);
        child.on("exit", (code) => resolve(code ?? 1));
      });
    });

    const exitCodes = await Promise.all(cliProcesses);
    for (const code of exitCodes) {
      assert.equal(code, 0);
    }

    await withMcpClient(mainRepo, env, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "Short-lived API doc entry",
          answer: "Expires quickly for testing.",
          category: "api-docs",
          evidence_type: "documentation_verified",
          validity_scope: "external",
          source_tag: "demo-api:v1",
          ttl_seconds: 1,
        },
      });

      await new Promise((r) => setTimeout(r, 1100));

      const maint = parseToolJson<{
        expired_candidates: number;
        wal_checkpoint: unknown;
      }>(
        await client.callTool({
          name: "cache_maintenance",
          arguments: {
            prune_stale_files: true,
            checkpoint_wal: true,
          },
        })
      );
      assert.ok(maint.expired_candidates >= 1);
      assert.ok(maint.wal_checkpoint !== null);
    });

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    const integrity = checkDb.prepare("PRAGMA integrity_check;").get() as {
      integrity_check: string;
    };
    const fkViolations = checkDb.prepare("PRAGMA foreign_key_check;").all();
    checkDb.close();

    assert.equal(integrity.integrity_check, "ok");
    assert.equal(fkViolations.length, 0);
  });

  it("keeps overlapping store and query requests consistent", async () => {
    const concurrentDbPath = path.join(tmpBase, "concurrent-cache.sqlite");
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: concurrentDbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(mainRepo, env, async (client) => {
      const stores = Array.from({ length: 8 }, (_, index) =>
        client.callTool({
          name: "store_semantic_cache",
          arguments: {
            question: `Concurrent writer prompt ${index}`,
            answer: `Answer ${index}`,
            category: "workflow",
            evidence_type: "source_verified",
            validity_scope: "repository",
            cited_files: ["README.md"],
          },
        })
      );
      const queries = Array.from({ length: 8 }, (_, index) =>
        client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: `Concurrent writer prompt ${index}`,
            category: "workflow",
          },
        })
      );
      await Promise.all([...stores, ...queries]);

      const db = new DatabaseSync(concurrentDbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT COUNT(*) AS count FROM cache_entries").get() as {
          count: number;
        };
        assert.equal(row.count, 8);
        assert.equal(
          (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
            .integrity_check,
          "ok"
        );
      } finally {
        db.close();
      }
    });
  });

  it("enforces source_tag isolation and strict versioned source_tag validation", async () => {
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(mainRepo, env, async (client) => {
      for (const badTag of ["vercel", "vite", "server", "stripe:latest"]) {
        const res = (await client.callTool({
          name: "store_semantic_cache",
          arguments: {
            question: `Unversioned external tag check ${badTag}`,
            answer: "Should be rejected.",
            category: "api-docs",
            evidence_type: "documentation_verified",
            validity_scope: "external",
            source_tag: badTag,
          },
        })) as { isError?: boolean };
        assert.equal(res.isError, true, `Expected rejection for tag "${badTag}"`);
      }

      const validStore = parseToolJson<{ stored: boolean }>(
        await client.callTool({
          name: "store_semantic_cache",
          arguments: {
            question: "How does webhook signature validation work?",
            answer: "Use Stripe-Signature header with 2026-02 SDK.",
            category: "error",
            evidence_type: "documentation_verified",
            validity_scope: "external",
            source_tag: "stripe:2026-02",
          },
        })
      );
      assert.equal(validStore.stored, true);

      const untaggedMiss = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "How does webhook signature validation work?",
            category: "error",
          },
        })
      );
      assert.equal(untaggedMiss.hit, false);

      const taggedHit = parseToolJson<{ hit: boolean; source_tag: string }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "How does webhook signature validation work?",
            category: "error",
            source_tag: "stripe:2026-02",
          },
        })
      );
      assert.equal(taggedHit.hit, true);
      assert.equal(taggedHit.source_tag, "stripe:2026-02");
    });
  });

  it("rejects directory and escaping symlink citations while allowing '..foo' root files", async () => {
    const outsideFile = path.join(tmpBase, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "top-secret\n");
    fs.symlinkSync(outsideFile, path.join(mainRepo, "escape-link.txt"));
    fs.writeFileSync(path.join(mainRepo, "..foo"), "dotdot-prefix-file\n");

    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(mainRepo, env, async (client) => {
      for (const badPath of [".", "src", "escape-link.txt"]) {
        const res = (await client.callTool({
          name: "store_semantic_cache",
          arguments: {
            question: `Should reject ${badPath}`,
            answer: "Invalid citation.",
            category: "architecture",
            evidence_type: "source_verified",
            validity_scope: "repository",
            cited_files: [badPath],
          },
        })) as { isError?: boolean };
        assert.equal(res.isError, true, `Expected error for cited path "${badPath}"`);
      }

      const dotDotFileStore = parseToolJson<{ stored: boolean; cited_files: string[] }>(
        await client.callTool({
          name: "store_semantic_cache",
          arguments: {
            question: "What is inside ..foo?",
            answer: "Contains dotdot-prefix-file.",
            category: "architecture",
            evidence_type: "source_verified",
            validity_scope: "repository",
            cited_files: ["..foo"],
          },
        })
      );
      assert.equal(dotDotFileStore.stored, true);
      assert.deepEqual(dotDotFileStore.cited_files, ["..foo"]);

      const hit = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "What is inside ..foo?",
            category: "architecture",
          },
        })
      );
      assert.equal(hit.hit, true);
    });
  });

  it("preserves sibling worktree/branch entries across cache_maintenance, --invalidate-files-stdin, and post-checkout", async () => {
    const featureOnlyFile = path.join(featureWorktree, "src/feature-only.ts");
    fs.writeFileSync(featureOnlyFile, "export const featureFlag = true;\n");

    const envFeature = {
      REPO_ROOT: featureWorktree,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };
    const envMain = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(featureWorktree, envFeature, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "What is featureFlag in feature worktree?",
          answer: "featureFlag is true (worktree).",
          category: "architecture",
          evidence_type: "source_verified",
          validity_scope: "worktree",
          cited_files: ["src/feature-only.ts", "README.md"],
        },
      });
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "What is featureFlag on feature branch?",
          answer: "featureFlag is true (branch).",
          category: "architecture",
          evidence_type: "source_verified",
          validity_scope: "branch",
          cited_files: ["src/feature-only.ts", "README.md"],
        },
      });
    });

    // Maintenance and hook invalidation in mainRepo must NOT delete featureWorktree entries.
    await withMcpClient(mainRepo, envMain, async (client) => {
      const maint = parseToolJson<{ stale_file_entries_found: number }>(
        await client.callTool({
          name: "cache_maintenance",
          arguments: {
            prune_stale_files: true,
            checkpoint_wal: false,
          },
        })
      );
      assert.equal(maint.stale_file_entries_found, 0);
    });

    const entryJs = path.resolve("dist/index.js");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [entryJs, "--invalidate-files-stdin"], {
        cwd: mainRepo,
        env: { ...process.env, ...envMain },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`--invalidate-files-stdin exited with ${code}`));
      });
      child.stdin.end("README.md\0src/feature-only.ts\0");
    });

    // Install hooks into commonDir and verify post-checkout handles null SHA without crashing.
    const commonHooksDir = path.join(path.dirname(dbPath), "hooks");
    fs.mkdirSync(commonHooksDir, { recursive: true });
    for (const hookName of [
      "invalidate-semantic-cache.zsh",
      "post-checkout",
      "post-merge",
      "post-rewrite",
    ]) {
      fs.copyFileSync(path.resolve("hooks", hookName), path.join(commonHooksDir, hookName));
      fs.chmodSync(path.join(commonHooksDir, hookName), 0o755);
    }

    const headSha = git(mainRepo, ["rev-parse", "HEAD"]);
    execFileSync(
      path.join(commonHooksDir, "post-checkout"),
      ["0000000000000000000000000000000000000000", headSha, "1"],
      {
        cwd: mainRepo,
        env: {
          ...process.env,
          CACHE_DB_PATH: dbPath,
          SEMANTIC_CACHE_MCP_DIR: process.cwd(),
        },
      }
    );

    await withMcpClient(featureWorktree, envFeature, async (client) => {
      const wtHit = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "What is featureFlag in feature worktree?",
            category: "architecture",
          },
        })
      );
      const brHit = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "What is featureFlag on feature branch?",
            category: "architecture",
          },
        })
      );
      assert.equal(wtHit.hit, true);
      assert.equal(brHit.hit, true);
    });
  });

  it("promotes merged branch entries that still verify to repository scope", async () => {
    const envFeature = {
      REPO_ROOT: featureWorktree,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };
    const envMain = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: dbPath,
      EMBEDDING_URL: ollama.url,
    };

    await withMcpClient(featureWorktree, envFeature, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "Promotion candidate citing stable README",
          answer: "Stable across main and feature.",
          category: "architecture",
          evidence_type: "source_verified",
          validity_scope: "branch",
          cited_files: ["README.md"],
        },
      });
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "Promotion candidate citing feature-only file",
          answer: "Only valid on the feature branch.",
          category: "architecture",
          evidence_type: "source_verified",
          validity_scope: "branch",
          cited_files: ["src/feature-only.ts"],
        },
      });
    });

    // Guard: promotion is refused while still on the source branch.
    await withMcpClient(featureWorktree, envFeature, async (client) => {
      const guarded = parseToolJson<{ ok: boolean; reason: string }>(
        await client.callTool({
          name: "promote_cache_entries",
          arguments: { source_branch: "feature/test", dry_run: true },
        })
      );
      assert.equal(guarded.ok, false);
      assert.equal(guarded.reason, "source_branch_is_current_branch");
    });

    await withMcpClient(mainRepo, envMain, async (client) => {
      const dry = parseToolJson<{
        ok: boolean;
        dry_run: boolean;
        promotable_count: number;
        promotable: Array<{ question: string }>;
        skipped: Array<{ reason: string; question: string }>;
      }>(
        await client.callTool({
          name: "promote_cache_entries",
          arguments: { source_branch: "feature/test", dry_run: true },
        })
      );
      assert.equal(dry.ok, true);
      assert.equal(dry.dry_run, true);
      assert.ok(dry.promotable_count >= 1);
      assert.ok(
        dry.promotable.some((p) => p.question.includes("stable README"))
      );

      const res = parseToolJson<{
        ok: boolean;
        promoted_count: number;
        promoted: Array<{ question: string }>;
        skipped: Array<{ reason: string; question: string }>;
      }>(
        await client.callTool({
          name: "promote_cache_entries",
          arguments: { source_branch: "feature/test" },
        })
      );
      assert.equal(res.ok, true);
      assert.ok(res.promoted_count >= 1);
      assert.ok(
        res.promoted.some((p) => p.question.includes("stable README"))
      );
      assert.ok(
        res.skipped.some(
          (s) =>
            s.reason === "stale_files" &&
            s.question.includes("feature-only file")
        )
      );

      // The promoted entry is now visible from main as repository scope.
      const hit = parseToolJson<{ hit: boolean; validity_scope: string }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "Promotion candidate citing stable README",
            category: "architecture",
          },
        })
      );
      assert.equal(hit.hit, true);
      assert.equal(hit.validity_scope, "repository");

      // The stale candidate was not promoted.
      const miss = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "Promotion candidate citing feature-only file",
            category: "architecture",
          },
        })
      );
      assert.equal(miss.hit, false);
    });

    // The promoted source row is deleted; the stale source row remains.
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const remaining = checkDb
        .prepare(
          `SELECT COUNT(*) AS cnt FROM cache_entries
           WHERE git_branch = 'feature/test' AND prompt_text LIKE 'Promotion candidate%'`
        )
        .get() as { cnt: number };
      assert.equal(remaining.cnt, 1);
    } finally {
      checkDb.close();
    }
  });

  it("rejects invalid numeric env vars and enforces LRU budget eviction on store and maintenance", async () => {
    const entryJs = path.resolve("dist/index.js");
    for (const [k, v] of [
      ["SIMILARITY_THRESHOLD", ""],
      ["SIMILARITY_THRESHOLD", "not-a-number"],
      ["MAX_CACHE_ENTRIES", "0"],
    ]) {
      const exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [entryJs, "--invalidate-files"], {
          cwd: mainRepo,
          env: {
            ...process.env,
            REPO_ROOT: mainRepo,
            CACHE_DB_PATH: dbPath,
            [k]: v,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.on("error", reject);
        child.on("exit", (code) => resolve(code ?? 1));
      });
      assert.notEqual(exitCode, 0, `Expected non-zero exit for ${k}="${v}"`);
    }

    const lruDbPath = path.join(tmpBase, "lru-cache.sqlite");
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: lruDbPath,
      EMBEDDING_URL: ollama.url,
      MAX_CACHE_ENTRIES: "2",
    };

    await withMcpClient(mainRepo, env, async (client) => {
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "First entry kept warm by query",
          answer: "Answer one.",
          category: "workflow",
          evidence_type: "source_verified",
          validity_scope: "repository",
          cited_files: ["README.md"],
        },
      });
      await new Promise((r) => setTimeout(r, 1100));

      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "Second entry never queried again",
          answer: "Answer two.",
          category: "workflow",
          evidence_type: "source_verified",
          validity_scope: "repository",
          cited_files: ["README.md"],
        },
      });
      await new Promise((r) => setTimeout(r, 1100));

      // Querying the first entry refreshes its last_accessed_at above the second entry.
      const firstHit = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "First entry kept warm by query",
            category: "workflow",
            allow_semantic: false,
          },
        })
      );
      assert.equal(firstHit.hit, true);

      // Storing a third entry triggers MAX_CACHE_ENTRIES=2 eviction, dropping the unqueried second entry.
      await client.callTool({
        name: "store_semantic_cache",
        arguments: {
          question: "Third entry triggers eviction",
          answer: "Answer three.",
          category: "workflow",
          evidence_type: "source_verified",
          validity_scope: "repository",
          cited_files: ["README.md"],
        },
      });

      const firstAfter = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "First entry kept warm by query",
            category: "workflow",
            allow_semantic: false,
          },
        })
      );
      const secondAfter = parseToolJson<{ hit: boolean }>(
        await client.callTool({
          name: "query_semantic_cache",
          arguments: {
            question: "Second entry never queried again",
            category: "workflow",
            allow_semantic: false,
          },
        })
      );
      assert.equal(firstAfter.hit, true);
      assert.equal(secondAfter.hit, false);

      const maint = parseToolJson<{
        remaining_entries: number;
        wal_bytes: number;
      }>(
        await client.callTool({
          name: "cache_maintenance",
          arguments: {
            prune_stale_files: true,
            checkpoint_wal: true,
          },
        })
      );
      assert.equal(maint.remaining_entries, 2);
      assert.equal(typeof maint.wal_bytes, "number");
    });
  });

  it("returns a semantic hit for a guard-compatible paraphrase and rejects guard violations", async () => {
    // Constant-vector embedder: every prompt maps to the same unit vector, so
    // cosine similarity is 1.0 and only the compatibility guard decides hits.
    const constVector = Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0));
    const constServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ embeddings: [constVector] }));
      });
    });
    await new Promise<void>((resolve) =>
      constServer.listen(0, "127.0.0.1", () => resolve())
    );
    const constAddr = constServer.address();
    const constUrl = `http://127.0.0.1:${
      typeof constAddr === "object" && constAddr ? constAddr.port : 0
    }/api/embed`;

    const semDbPath = path.join(tmpBase, "semantic-hit-cache.sqlite");
    const env = {
      REPO_ROOT: mainRepo,
      CACHE_DB_PATH: semDbPath,
      EMBEDDING_URL: constUrl,
    };

    try {
      await withMcpClient(mainRepo, env, async (client) => {
        const stored = parseToolJson<{ stored: boolean }>(
          await client.callTool({
            name: "store_semantic_cache",
            arguments: {
              question:
                "How does the cache_db_path setting affect the semantic cache lookup behavior?",
              answer: "It relocates the SQLite database file.",
              category: "workflow",
              evidence_type: "source_verified",
              validity_scope: "repository",
              cited_files: ["README.md"],
            },
          })
        );
        assert.equal(stored.stored, true);

        // Paraphrase: identical material-token set ({cache_db_path}), no
        // polarity words, different prompt_hash -> must be a semantic hit.
        const semHit = parseToolJson<{
          hit: boolean;
          match_type?: string;
          similarity?: number;
        }>(
          await client.callTool({
            name: "query_semantic_cache",
            arguments: {
              question:
                "In what way does the cache_db_path setting change semantic cache lookup behavior?",
              category: "workflow",
            },
          })
        );
        assert.equal(semHit.hit, true);
        assert.equal(semHit.match_type, "semantic");
        assert.ok(
          typeof semHit.similarity === "number" && semHit.similarity >= 0.88,
          `expected similarity >= 0.88, got ${semHit.similarity}`
        );

        // Material-token mutation: REDIS_URL replaces CACHE_DB_PATH -> guard rejects.
        const tokenMiss = parseToolJson<{ hit: boolean }>(
          await client.callTool({
            name: "query_semantic_cache",
            arguments: {
              question:
                "In what way does the redis_url setting change semantic cache lookup behavior?",
              category: "workflow",
            },
          })
        );
        assert.equal(tokenMiss.hit, false);

        // Negation added -> polarity guard rejects despite identical tokens.
        const negMiss = parseToolJson<{ hit: boolean }>(
          await client.callTool({
            name: "query_semantic_cache",
            arguments: {
              question:
                "Why doesn't the cache_db_path setting change semantic cache lookup behavior?",
              category: "workflow",
            },
          })
        );
        assert.equal(negMiss.hit, false);

        const stats = parseToolJson<{ semantic_hits: number }>(
          await client.callTool({
            name: "cache_statistics",
            arguments: {},
          })
        );
        assert.ok(stats.semantic_hits >= 1);
      });
    } finally {
      await new Promise<void>((resolve) => constServer.close(() => resolve()));
    }
  });
});
