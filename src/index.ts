import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeDatabase, runWithBusyRetry } from "./database.js";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

type Category = "architecture" | "api-docs" | "error" | "workflow";
type EvidenceType =
  | "source_verified"
  | "documentation_verified"
  | "test_verified";
type ValidityScope = "repository" | "branch" | "worktree" | "external";

interface GitContext {
  repoRoot: string;
  commonDir: string;
  worktreeGitDir: string;
  branchLabel: string;
}

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function resolveGitContext(fallbackRoot: string): GitContext {
  const repoRoot = path.resolve(
    runGit(fallbackRoot, ["rev-parse", "--show-toplevel"]) ?? fallbackRoot
  );
  const rawCommon =
    runGit(repoRoot, ["rev-parse", "--git-common-dir"]) ?? ".git";
  const rawWorktreeGit =
    runGit(repoRoot, ["rev-parse", "--absolute-git-dir"]) ??
    path.join(repoRoot, ".git");

  const commonDir = path.resolve(repoRoot, rawCommon);
  const worktreeGitDir = path.resolve(repoRoot, rawWorktreeGit);

  const symRef = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  let branchLabel = symRef || "unknown";
  if (symRef === "HEAD") {
    const sha = runGit(repoRoot, ["rev-parse", "--short=12", "HEAD"]);
    branchLabel = sha ? `detached:${sha}` : "detached";
  }

  return { repoRoot, commonDir, worktreeGitDir, branchLabel };
}

const GIT_CTX = resolveGitContext(process.env.REPO_ROOT ?? process.cwd());
const REPO_ROOT = GIT_CTX.repoRoot;
const REPO_ROOT_REAL = (() => {
  try {
    return fsSync.realpathSync(REPO_ROOT);
  } catch {
    return path.resolve(REPO_ROOT);
  }
})();
const MAX_CITED_FILE_BYTES = 16 * 1024 * 1024;
const SQL_IN_CHUNK_SIZE = 500;
const DB_PATH = path.resolve(
  process.env.CACHE_DB_PATH ??
    path.join(GIT_CTX.commonDir, "semantic-cache.sqlite")
);
const EMBEDDING_URL =
  process.env.EMBEDDING_URL ?? "http://127.0.0.1:11434/api/embed";
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? "nomic-embed-text";
function parseNumericEnv(
  name: string,
  defaultValue: number,
  opts: { min: number; max: number; integer?: boolean }
): number {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Environment variable ${name} must not be empty`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${name} must be a finite number (got "${raw}")`);
  }
  if (opts.integer && !Number.isInteger(parsed)) {
    throw new Error(`Environment variable ${name} must be an integer (got "${raw}")`);
  }
  if (parsed < opts.min || parsed > opts.max) {
    throw new Error(
      `Environment variable ${name} must be between ${opts.min} and ${opts.max} (got ${parsed})`
    );
  }
  return parsed;
}

const DEFAULT_THRESHOLD = parseNumericEnv("SIMILARITY_THRESHOLD", 0.88, {
  min: 0,
  max: 1,
});
const DEFAULT_DOC_TTL_SECONDS = parseNumericEnv(
  "DEFAULT_DOC_TTL_SECONDS",
  7 * 24 * 60 * 60,
  { min: 1, max: 31536000, integer: true }
);
const MAX_CANDIDATE_SCAN = parseNumericEnv("MAX_CANDIDATE_SCAN", 500, {
  min: 1,
  max: 100000,
  integer: true,
});
const MAX_CACHE_ENTRIES = parseNumericEnv("MAX_CACHE_ENTRIES", 2000, {
  min: 1,
  max: 100000,
  integer: true,
});
const EMBEDDING_TIMEOUT_MS = parseNumericEnv("EMBEDDING_TIMEOUT_MS", 5000, {
  min: 100,
  max: 120000,
  integer: true,
});

let db!: DatabaseSync;
let dbClosed = false;

function closeDatabase(): void {
  if (dbClosed || !db) return;
  dbClosed = true;
  try {
    db.close();
  } catch {
    // Ignore close errors during shutdown.
  }
}

function runReadSnapshot<T>(fn: () => T): T {
  db.exec("BEGIN DEFERRED");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure if transaction already aborted
    }
    throw err;
  }
}

async function runImmediateWrite<T>(fn: () => T, maxRetries = 5): Promise<T> {
  return runWithBusyRetry(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction already aborted
      }
      throw err;
    }
  }, maxRetries);
}

async function recordRead(outcome: "exact_hits" | "semantic_hits" | "misses" | "read_errors"): Promise<void> {
  await runImmediateWrite(() => {
    db.prepare(`UPDATE cache_statistics SET reads = reads + 1, ${outcome} = ${outcome} + 1 WHERE id = 1`).run();
  });
}

function nowEpoch(): number {
  return Math.floor(Date.now() / 1000);
}

function normalizePrompt(input: string): string {
  return input.trim().replace(/\s+/g, " ");
}

function hashPrompt(normalizedPrompt: string): string {
  return crypto.createHash("sha256").update(normalizedPrompt).digest("hex");
}

function normalizeSourceTag(tag?: string | null): string | null {
  if (!tag) return null;
  const trimmed = tag.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function hasVersionQualifier(tag: string): boolean {
  return /(?:[:@]\s*v?\d|(?:^|[-_.:@/])v\d+|\d+\.\d+)/.test(tag);
}

// --- Embedding Validation & Float32 BLOB Codec ---
function validateEmbeddingArray(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("Embedding must be a non-empty array");
  }
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`Non-finite embedding value at index ${i}`);
    }
  }
  return raw as number[];
}

function floatArrayToBlob(vec: number[]): Buffer {
  const f32 = new Float32Array(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function blobToFloat32Array(
  blob: unknown,
  expectedDims: number
): Float32Array | null {
  if (!(blob instanceof Uint8Array)) return null;
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
  const dims = blob.byteLength / 4;
  if (dims !== expectedDims) return null;

  const aligned = Buffer.allocUnsafe(blob.byteLength);
  Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).copy(aligned);
  const view = new Float32Array(aligned.buffer, aligned.byteOffset, dims);
  for (let i = 0; i < view.length; i++) {
    if (!Number.isFinite(view[i])) return null;
  }
  return view;
}

function cosineSimilarityFloat32(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return -1;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? -1 : dot / denom;
}

// --- Symmetric Guard: Material Tokens & Polarity/Negation ---
const MATERIAL_TOKEN_RE =
  /(?:\b(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+\b)|\b(?:v?\d+(?:[.-]\d+)*|[a-z]+(?:[_-][a-z0-9]+)+|[a-z]+[A-Z][a-zA-Z0-9]*|[A-Z]{2,}[a-z0-9]*)\b/g;

function extractMaterialTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.match(MATERIAL_TOKEN_RE) ?? [];
  for (const raw of matches) {
    tokens.add(raw.toLowerCase());
  }
  return tokens;
}

const OPPOSITE_PAIRS: Array<[string, string]> = [
  ["enable", "disable"],
  ["enabled", "disabled"],
  ["allow", "deny"],
  ["allowed", "denied"],
  ["include", "exclude"],
  ["with", "without"],
  ["sync", "async"],
  ["synchronous", "asynchronous"],
  ["required", "optional"],
  ["mandatory", "optional"],
  ["authenticated", "unauthenticated"],
  ["authorized", "unauthorized"],
  ["idempotent", "non-idempotent"],
  ["mutable", "immutable"],
  ["read-only", "read-write"],
  ["local", "remote"],
  ["internal", "external"],
];

const OPPOSITE_PAIR_REGEXES: Array<readonly [RegExp, RegExp]> = OPPOSITE_PAIRS.map(
  ([x, y]) => [new RegExp(`\\b${x}\\b`, "i"), new RegExp(`\\b${y}\\b`, "i")] as const
);

const NEGATION_WORDS_RE =
  /\b(?:no|not|never|none|neither|without|cannot|can't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|won't|wouldn't|shouldn't|couldn't|hasn't|haven't|hadn't|mustn't|prevent|prevents|block|blocks|reject|rejects|skip|skips|omit|omits)\b/gi;

function hasPolarityMismatch(a: string, b: string): boolean {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();

  for (const [reX, reY] of OPPOSITE_PAIR_REGEXES) {
    if (
      (reX.test(lowerA) && reY.test(lowerB)) ||
      (reY.test(lowerA) && reX.test(lowerB))
    ) {
      return true;
    }
  }

  const negCountA = (lowerA.match(NEGATION_WORDS_RE) ?? []).length;
  const negCountB = (lowerB.match(NEGATION_WORDS_RE) ?? []).length;
  return negCountA !== negCountB;
}

function passesCompatibilityGuard(
  incomingQuestion: string,
  cachedPrompt: string
): boolean {
  if (hasPolarityMismatch(incomingQuestion, cachedPrompt)) {
    return false;
  }

  const incomingTokens = extractMaterialTokens(incomingQuestion);
  const cachedTokens = extractMaterialTokens(cachedPrompt);

  for (const tok of incomingTokens) {
    if (!cachedTokens.has(tok)) return false;
  }
  for (const tok of cachedTokens) {
    if (!incomingTokens.has(tok)) return false;
  }

  return true;
}

function isWithinRoot(baseDir: string, candidatePath: string): string | null {
  const rel = path.relative(baseDir, candidatePath);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(".." + path.sep) ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

function resolvePathPreservingMissingTail(absTarget: string): string {
  let probe = absTarget;
  const tail: string[] = [];
  while (true) {
    try {
      const realBase = fsSync.realpathSync(probe);
      return tail.length === 0 ? realBase : path.join(realBase, ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = path.dirname(probe);
        if (parent === probe) {
          return absTarget;
        }
        tail.push(path.basename(probe));
        probe = parent;
        continue;
      }
      throw err;
    }
  }
}

function toRepoRelativePath(filePath: string): string {
  const isAbs = path.isAbsolute(filePath);
  const lexicalTarget = isAbs
    ? path.resolve(filePath)
    : path.resolve(REPO_ROOT, filePath);

  if (!isAbs && isWithinRoot(REPO_ROOT, lexicalTarget) === null) {
    throw new Error(`Path escapes or equals repository root: ${filePath}`);
  }

  const realTarget = resolvePathPreservingMissingTail(lexicalTarget);
  const rel = isWithinRoot(REPO_ROOT_REAL, realTarget);
  if (rel === null) {
    throw new Error(`Path escapes or equals repository root: ${filePath}`);
  }
  return rel;
}

interface VerifiedFileStat {
  realPath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

function resolveVerifiedRegularFileSync(relPath: string): VerifiedFileStat | null {
  const candidatePath = path.join(REPO_ROOT_REAL, relPath);
  let realPath: string;
  try {
    realPath = fsSync.realpathSync(candidatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return null;
    }
    throw err;
  }

  if (isWithinRoot(REPO_ROOT_REAL, realPath) === null) {
    return null;
  }

  let st: fsSync.Stats;
  try {
    st = fsSync.statSync(realPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }

  if (!st.isFile() || st.size > MAX_CITED_FILE_BYTES) {
    return null;
  }
  return {
    realPath,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
  };
}

interface FileSnapshot {
  sha256: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

async function computeFileSnapshot(relPath: string): Promise<FileSnapshot | null> {
  const candidatePath = path.join(REPO_ROOT_REAL, relPath);
  let realPath: string;
  try {
    realPath = await fs.realpath(candidatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return null;
    }
    throw err;
  }

  if (isWithinRoot(REPO_ROOT_REAL, realPath) === null) {
    return null;
  }

  let st: fsSync.Stats;
  try {
    st = await fs.stat(realPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }

  if (!st.isFile() || st.size > MAX_CITED_FILE_BYTES) {
    return null;
  }

  const sha256 = await new Promise<string | null>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fsSync.createReadStream(realPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
        resolve(null);
      } else {
        reject(err);
      }
    });
  });

  if (!sha256) return null;
  return {
    sha256,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
  };
}

async function computeFileHash(relPath: string): Promise<string | null> {
  const snap = await computeFileSnapshot(relPath);
  return snap ? snap.sha256 : null;
}

async function readBoundedErrorText(
  response: Response,
  maxBytes = 1024
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function embedText(text: string): Promise<number[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBEDDING_TIMEOUT_MS);
  try {
    const response = await fetch(EMBEDDING_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: text }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await readBoundedErrorText(response, 1024);
      throw new Error(`Embedding request failed (${response.status}): ${body}`);
    }
    const data = (await response.json()) as {
      embeddings?: unknown[][];
      embedding?: unknown[];
    };

    const rawVec =
      Array.isArray(data.embeddings) && Array.isArray(data.embeddings[0])
        ? data.embeddings[0]
        : Array.isArray(data.embedding)
          ? data.embedding
          : null;

    if (!rawVec) {
      throw new Error("Unexpected embedding response format");
    }
    return validateEmbeddingArray(rawVec);
  } finally {
    clearTimeout(timer);
  }
}

interface CacheRow {
  id: string;
  prompt_hash: string;
  prompt_text: string;
  answer_text: string;
  category: Category;
  evidence_type: EvidenceType;
  source_tag: string | null;
  validity_scope: ValidityScope;
  git_branch: string;
  worktree_git_dir: string;
  embedding_blob: Uint8Array;
  embedding_model: string;
  embedding_dimensions: number;
  last_accessed_at: number;
  expires_at: number | null;
}

function isScopeCompatible(
  row: Pick<CacheRow, "validity_scope" | "git_branch" | "worktree_git_dir">,
  git: GitContext
): boolean {
  switch (row.validity_scope) {
    case "repository":
    case "external":
      return true;
    case "branch":
      return row.git_branch === git.branchLabel;
    case "worktree":
      return (
        row.worktree_git_dir === git.worktreeGitDir &&
        row.git_branch === git.branchLabel
      );
  }
}

type VerifiedEntryRow = Pick<
  CacheRow,
  | "id"
  | "prompt_text"
  | "answer_text"
  | "category"
  | "evidence_type"
  | "source_tag"
  | "validity_scope"
  | "git_branch"
  | "worktree_git_dir"
  | "last_accessed_at"
  | "expires_at"
>;

async function verifyEntryFreshness(
  rowId: string,
  now: number,
  git: GitContext
): Promise<{ valid: boolean; entry?: VerifiedEntryRow; citedFiles: string[] }> {
  const snapshot = runReadSnapshot(() => {
    const freshRow = db
      .prepare(
        `SELECT id, prompt_text, answer_text, category, evidence_type, source_tag,
                validity_scope, git_branch, worktree_git_dir, last_accessed_at, expires_at
         FROM cache_entries WHERE id = ?`
      )
      .get(rowId) as VerifiedEntryRow | undefined;

    if (!freshRow) return null;

    const deps = db
      .prepare(`SELECT file_path, sha256 FROM entry_file_deps WHERE entry_id = ?`)
      .all(rowId) as Array<{ file_path: string; sha256: string }>;

    return { freshRow, deps };
  });

  if (!snapshot) return { valid: false, citedFiles: [] };
  const { freshRow, deps } = snapshot;

  if (freshRow.expires_at !== null && now >= freshRow.expires_at) {
    return { valid: false, citedFiles: [] };
  }
  if (!isScopeCompatible(freshRow, git)) {
    return { valid: false, citedFiles: [] };
  }

  for (const dep of deps) {
    const currentHash = await computeFileHash(dep.file_path);
    if (!currentHash || currentHash !== dep.sha256) {
      return { valid: false, citedFiles: deps.map((d) => d.file_path) };
    }
  }

  return {
    valid: true,
    entry: freshRow,
    citedFiles: deps.map((d) => d.file_path),
  };
}

async function touchEntryAccess(
  entryId: string,
  now: number,
  previousAccess: number
): Promise<void> {
  if (now <= previousAccess) return;
  try {
    await runImmediateWrite(() => {
      db.prepare(
        `UPDATE cache_entries SET last_accessed_at = ? WHERE id = ? AND last_accessed_at < ?`
      ).run(now, entryId, now);
    });
  } catch {
    // Non-fatal: access timestamp update failure must not fail a valid read hit
  }
}

function evictExcessEntries(budget: number, excludeId?: string): number {
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM cache_entries`)
    .get() as { cnt: number };
  const excess = countRow.cnt - budget;
  if (excess <= 0) return 0;

  const victims = excludeId
    ? (db
        .prepare(
          `SELECT id FROM cache_entries
           WHERE id != ?
           ORDER BY COALESCE(NULLIF(last_accessed_at, 0), updated_at) ASC,
                    updated_at ASC,
                    created_at ASC,
                    id ASC
           LIMIT ?`
        )
        .all(excludeId, excess) as Array<{ id: string }>)
    : (db
        .prepare(
          `SELECT id FROM cache_entries
           ORDER BY COALESCE(NULLIF(last_accessed_at, 0), updated_at) ASC,
                    updated_at ASC,
                    created_at ASC,
                    id ASC
           LIMIT ?`
        )
        .all(excess) as Array<{ id: string }>);

  const del = db.prepare(`DELETE FROM cache_entries WHERE id = ?`);
  for (const v of victims) {
    del.run(v.id);
  }
  return victims.length;
}

async function deleteEntriesByIds(entryIds: string[]): Promise<number> {
  if (entryIds.length === 0) return 0;
  const uniqueIds = Array.from(new Set(entryIds));
  return runImmediateWrite(() => {
    const delStmt = db.prepare(`DELETE FROM cache_entries WHERE id = ?`);
    for (const id of uniqueIds) {
      delStmt.run(id);
    }
    return uniqueIds.length;
  });
}

function queryEntryIdsByFilePaths(
  relPaths: string[],
  scopeGit?: GitContext
): string[] {
  const ids = new Set<string>();
  for (let i = 0; i < relPaths.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = relPaths.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    if (scopeGit) {
      const rows = db
        .prepare(
          `SELECT DISTINCT d.entry_id, c.validity_scope, c.git_branch, c.worktree_git_dir
           FROM entry_file_deps d
           JOIN cache_entries c ON c.id = d.entry_id
           WHERE d.file_path IN (${placeholders})`
        )
        .all(...chunk) as Array<{
        entry_id: string;
        validity_scope: ValidityScope;
        git_branch: string;
        worktree_git_dir: string;
      }>;
      for (const r of rows) {
        if (isScopeCompatible(r, scopeGit)) {
          ids.add(r.entry_id);
        }
      }
    } else {
      const rows = db
        .prepare(
          `SELECT DISTINCT entry_id FROM entry_file_deps WHERE file_path IN (${placeholders})`
        )
        .all(...chunk) as Array<{ entry_id: string }>;
      for (const r of rows) {
        ids.add(r.entry_id);
      }
    }
  }
  return Array.from(ids);
}

async function readNulDelimitedStdin(): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.split("\0").filter((s) => s.length > 0);
}

async function runInvalidateCli(): Promise<boolean> {
  if (
    !process.argv.includes("--invalidate-files") &&
    !process.argv.includes("--invalidate-files-stdin")
  ) {
    return false;
  }

  let rawFiles: string[] = [];
  if (process.argv.includes("--invalidate-files-stdin")) {
    rawFiles = await readNulDelimitedStdin();
  } else {
    const flagIdx = process.argv.indexOf("--invalidate-files");
    rawFiles = process.argv.slice(flagIdx + 1).filter(Boolean);
  }
  if (rawFiles.length > 0) {
    const relPaths: string[] = [];
    for (const f of rawFiles) {
      try {
        relPaths.push(toRepoRelativePath(f));
      } catch {
        // Ignore paths outside current worktree root
      }
    }
    const uniqueRel = Array.from(new Set(relPaths));
    if (uniqueRel.length > 0) {
      const scopedEntryIds = queryEntryIdsByFilePaths(uniqueRel, GIT_CTX);
      await deleteEntriesByIds(scopedEntryIds);
    }
  }
  return true;
}

const server = new McpServer({
  name: "repo-semantic-cache",
  version: "0.6.0",
});

server.registerTool(
  "query_semantic_cache",
  {
    title: "Query Semantic Cache",
    description:
      "Retrieve previously verified knowledge with strict category/source_tag isolation, matching embedding model/dimensions, symmetric compatibility checks, and pre-return revalidation.",
    inputSchema: z.object({
      question: z.string().min(1).max(2000),
      category: z.enum(["architecture", "api-docs", "error", "workflow"]),
      source_tag: z.string().min(1).max(120).optional(),
      allow_semantic: z.boolean().optional().default(true),
      min_similarity: z.number().min(0.8).max(1).optional(),
    }),
  },
  async ({ question, category, source_tag, allow_semantic, min_similarity }) => {
    const git = resolveGitContext(REPO_ROOT);
    const normalizedTag = normalizeSourceTag(source_tag);

    if (
      category === "api-docs" &&
      (!normalizedTag || !hasVersionQualifier(normalizedTag))
    ) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { hit: false, reason: "api_docs_requires_versioned_source_tag" },
              null,
              2
            ),
          },
        ],
      };
    }

    const threshold = min_similarity ?? DEFAULT_THRESHOLD;
    const normalized = normalizePrompt(question);
    const promptHash = hashPrompt(normalized);
    const now = nowEpoch();

    const baseClauses: string[] = ["category = ?"];
    const baseParams: Array<string | number> = [category];
    if (normalizedTag) {
      baseClauses.push("source_tag = ?");
      baseParams.push(normalizedTag);
    } else {
      baseClauses.push("source_tag IS NULL", "validity_scope != 'external'");
    }

    const exactRows = db
      .prepare(
        `SELECT id
         FROM cache_entries
         WHERE ${baseClauses.join(" AND ")} AND prompt_hash = ?
         ORDER BY
           CASE validity_scope
             WHEN 'worktree' THEN 0
             WHEN 'branch' THEN 1
             ELSE 2
           END ASC,
           created_at DESC,
           id ASC`
      )
      .all(...baseParams, promptHash) as Array<{ id: string }>;

    for (const row of exactRows) {
      const check = await verifyEntryFreshness(row.id, now, git);
      if (check.valid && check.entry) {
        const entry = check.entry;
        await touchEntryAccess(entry.id, now, entry.last_accessed_at);
        await recordRead("exact_hits");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  hit: true,
                  match_type: "exact",
                  entry_id: entry.id,
                  category: entry.category,
                  evidence_type: entry.evidence_type,
                  validity_scope: entry.validity_scope,
                  source_tag: entry.source_tag,
                  cited_files: check.citedFiles,
                  verification_caveat:
                    "Verify against current source/config/tests before relying on behavioral or transitive correctness.",
                  answer: entry.answer_text,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    }

    if (!allow_semantic) {
      await recordRead("misses");
      return {
        content: [{ type: "text", text: JSON.stringify({ hit: false }, null, 2) }],
      };
    }

    let queryVecArr: number[];
    try {
      queryVecArr = await embedText(normalized);
    } catch (err) {
      await recordRead("read_errors");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                hit: false,
                semantic_degraded: true,
                semantic_error: err instanceof Error ? err.message : String(err),
                worktree_git_dir: git.worktreeGitDir,
                branch: git.branchLabel,
              },
              null,
              2
            ),
          },
        ],
      };
    }
    const queryVec = new Float32Array(queryVecArr);

    const candidates = db
      .prepare(
        `SELECT id, prompt_text, answer_text, category, evidence_type, source_tag,
                validity_scope, git_branch, worktree_git_dir,
                embedding_blob, embedding_model, embedding_dimensions, expires_at
         FROM cache_entries
         WHERE ${baseClauses.join(" AND ")}
           AND embedding_model = ?
           AND embedding_dimensions = ?
           AND (expires_at IS NULL OR expires_at > ?)
           AND (
             validity_scope IN ('repository', 'external')
             OR (validity_scope = 'branch' AND git_branch = ?)
             OR (validity_scope = 'worktree' AND worktree_git_dir = ? AND git_branch = ?)
           )
         ORDER BY updated_at DESC, id ASC
         LIMIT ?`
      )
      .all(
        ...baseParams,
        EMBEDDING_MODEL,
        queryVec.length,
        now,
        git.branchLabel,
        git.worktreeGitDir,
        git.branchLabel,
        MAX_CANDIDATE_SCAN
      ) as unknown as CacheRow[];

    const scored: Array<{ row: CacheRow; similarity: number }> = [];
    for (const row of candidates) {
      if (!isScopeCompatible(row, git)) continue;
      if (row.expires_at !== null && now >= row.expires_at) continue;
      if (!passesCompatibilityGuard(normalized, row.prompt_text)) continue;

      const rowVec = blobToFloat32Array(
        row.embedding_blob,
        row.embedding_dimensions
      );
      if (!rowVec) continue;

      const sim = cosineSimilarityFloat32(queryVec, rowVec);
      if (sim >= threshold) {
        scored.push({ row, similarity: sim });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    const topCandidates = scored.slice(0, 5);

    for (const item of topCandidates) {
      const check = await verifyEntryFreshness(item.row.id, now, git);
      if (check.valid && check.entry) {
        const entry = check.entry;
        await touchEntryAccess(entry.id, now, entry.last_accessed_at);
        await recordRead("semantic_hits");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  hit: true,
                  match_type: "semantic",
                  entry_id: entry.id,
                  similarity: Number(item.similarity.toFixed(4)),
                  embedding_model: item.row.embedding_model,
                  category: entry.category,
                  evidence_type: entry.evidence_type,
                  validity_scope: entry.validity_scope,
                  source_tag: entry.source_tag,
                  cited_files: check.citedFiles,
                  verification_caveat:
                    "Semantic match only; inspect source/config/tests when implementation or behavioral correctness matters.",
                  answer: entry.answer_text,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    }

    await recordRead("misses");
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              hit: false,
              worktree_git_dir: git.worktreeGitDir,
              branch: git.branchLabel,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "store_semantic_cache",
  {
    title: "Store Verified Cache Entry",
    description:
      "Idempotently store or update verified knowledge with explicit evidence_type, validity_scope, cited_files, and embedding model metadata.",
    inputSchema: z
      .object({
        question: z.string().min(1).max(2000),
        answer: z.string().min(1).max(16000),
        category: z.enum(["architecture", "api-docs", "error", "workflow"]),
        evidence_type: z.enum([
          "source_verified",
          "documentation_verified",
          "test_verified",
        ]),
        validity_scope: z.enum(["repository", "branch", "worktree", "external"]),
        cited_files: z.array(z.string().min(1)).max(50).optional(),
        source_tag: z.string().min(1).max(120).optional(),
        ttl_seconds: z.number().int().positive().max(31536000).optional(),
      })
      .refine(
        (data) => {
          if (data.category === "api-docs" || data.validity_scope === "external") {
            const tag = normalizeSourceTag(data.source_tag);
            return Boolean(tag && hasVersionQualifier(tag));
          }
          return true;
        },
        {
          message:
            "api-docs and external entries require a versioned source_tag (e.g. 'stripe:2026-02').",
        }
      )
      .refine(
        (data) =>
          (data.cited_files && data.cited_files.length > 0) ||
          data.ttl_seconds !== undefined ||
          data.source_tag !== undefined,
        {
          message:
            "Provide at least one anchor: cited_files, source_tag, or ttl_seconds.",
        }
      ),
  },
  async ({
    question,
    answer,
    category,
    evidence_type,
    validity_scope,
    cited_files,
    source_tag,
    ttl_seconds,
  }) => {
    const git = resolveGitContext(REPO_ROOT);
    const normalized = normalizePrompt(question);
    const promptHash = hashPrompt(normalized);
    const normalizedTag = normalizeSourceTag(source_tag);
    const scopeBranch = validity_scope === "branch" || validity_scope === "worktree"
      ? git.branchLabel
      : "";
    const scopeWorktree = validity_scope === "worktree" ? git.worktreeGitDir : "";
    const embeddingArr = await embedText(normalized);
    const embeddingBlob = floatArrayToBlob(embeddingArr);
    const now = nowEpoch();

    const uniqueRelPaths = Array.from(
      new Set((cited_files ?? []).map(toRepoRelativePath))
    );
    const hashedDeps: Array<FileSnapshot & { file_path: string }> = [];

    for (const relPath of uniqueRelPaths) {
      const snap = await computeFileSnapshot(relPath);
      if (!snap) {
        throw new Error(`Cited file does not exist in current worktree: ${relPath}`);
      }
      hashedDeps.push({ file_path: relPath, ...snap });
    }

    const effectiveTtl =
      ttl_seconds ??
      (hashedDeps.length === 0 || validity_scope === "external"
        ? DEFAULT_DOC_TTL_SECONDS
        : null);
    const expiresAt = effectiveTtl !== null ? now + effectiveTtl : null;
    const newId = crypto.randomUUID();

    const persistedId = await runImmediateWrite(() => {
      for (const dep of hashedDeps) {
        const verified = resolveVerifiedRegularFileSync(dep.file_path);
        if (!verified) {
          throw new Error(
            `Cited file is missing, oversized, or not a regular in-repo file: ${dep.file_path}`
          );
        }
        if (
          verified.size !== dep.size ||
          verified.mtimeMs !== dep.mtimeMs ||
          verified.ctimeMs !== dep.ctimeMs
        ) {
          throw new Error(
            `Snapshot drift detected on cited file before store: ${dep.file_path}`
          );
        }
      }

      const existing = db.prepare(
        `SELECT id FROM cache_entries WHERE prompt_hash = ? AND category = ? AND source_key = ?
         AND validity_scope = ? AND git_branch = ? AND worktree_git_dir = ?`
      ).get(promptHash, category, normalizedTag ?? "", validity_scope, scopeBranch, scopeWorktree);
      db.prepare(
        `INSERT INTO cache_entries (
           id, prompt_hash, prompt_text, answer_text, category, evidence_type,
           source_tag, validity_scope, git_branch, worktree_git_dir,
           embedding_blob, embedding_model, embedding_dimensions,
           created_at, updated_at, last_accessed_at, expires_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(
           prompt_hash,
           category,
           source_key,
           validity_scope,
           git_branch,
           worktree_git_dir
         ) DO UPDATE SET
           prompt_text = excluded.prompt_text,
           answer_text = excluded.answer_text,
           evidence_type = excluded.evidence_type,
           embedding_blob = excluded.embedding_blob,
           embedding_model = excluded.embedding_model,
           embedding_dimensions = excluded.embedding_dimensions,
           updated_at = excluded.updated_at,
           last_accessed_at = excluded.last_accessed_at,
           expires_at = excluded.expires_at`
      ).run(
        newId,
        promptHash,
        normalized,
        answer,
        category,
        evidence_type,
        normalizedTag,
        validity_scope,
        scopeBranch,
        scopeWorktree,
        embeddingBlob,
        EMBEDDING_MODEL,
        embeddingArr.length,
        now,
        now,
        now,
        expiresAt
      );
      db.prepare(`UPDATE cache_statistics SET ${existing ? "write_updates" : "write_inserts"} = ${existing ? "write_updates" : "write_inserts"} + 1 WHERE id = 1`).run();

      const activeRow = db
        .prepare(
          `SELECT id FROM cache_entries
           WHERE prompt_hash = ?
             AND category = ?
             AND source_key = ?
             AND validity_scope = ?
             AND git_branch = ?
             AND worktree_git_dir = ?`
        )
        .get(
          promptHash,
          category,
          normalizedTag ?? "",
          validity_scope,
          scopeBranch,
          scopeWorktree
        ) as { id: string };

      db.prepare(`DELETE FROM entry_file_deps WHERE entry_id = ?`).run(
        activeRow.id
      );
      const insertDep = db.prepare(
        `INSERT INTO entry_file_deps (entry_id, file_path, sha256) VALUES (?, ?, ?)`
      );
      for (const dep of hashedDeps) {
        insertDep.run(activeRow.id, dep.file_path, dep.sha256);
      }

      evictExcessEntries(MAX_CACHE_ENTRIES, activeRow.id);

      return activeRow.id;
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              stored: true,
              entry_id: persistedId,
              category,
              evidence_type,
              validity_scope,
              embedding_model: EMBEDDING_MODEL,
              embedding_dimensions: embeddingArr.length,
              git_branch: git.branchLabel,
              worktree_git_dir: git.worktreeGitDir,
              source_tag: normalizedTag,
              expires_at: expiresAt,
              cited_files: hashedDeps.map((d) => d.file_path),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "report_cache_false_positive",
  {
    title: "Report Cache False Positive",
    description: "Record that a returned semantic cache entry was not relevant or correct for the query. Pass its entry_id from query_semantic_cache.",
    inputSchema: z.object({
      entry_id: z.string().uuid(),
      reason: z.string().max(2000).optional(),
    }),
  },
  async ({ entry_id, reason }) => {
    await runImmediateWrite(() => {
      db.prepare("INSERT INTO cache_feedback(id, entry_id, feedback_type, reason, created_at) VALUES (?, ?, 'false_positive', ?, ?)")
        .run(crypto.randomUUID(), entry_id, reason?.trim() || null, nowEpoch());
      db.prepare("UPDATE cache_statistics SET false_positives = false_positives + 1 WHERE id = 1").run();
    });
    return {
      content: [{ type: "text", text: JSON.stringify({ recorded: true, entry_id, feedback_type: "false_positive" }, null, 2) }],
    };
  }
);

server.registerTool(
  "cache_statistics",
  {
    title: "Cache Statistics",
    description: "Read cumulative cache query, hit, miss, write, and false-positive counts.",
    inputSchema: z.object({}),
  },
  async () => {
    const stats = db.prepare("SELECT reads, exact_hits, semantic_hits, misses, read_errors, write_inserts, write_updates, false_positives FROM cache_statistics WHERE id = 1").get() as {
      reads: number; exact_hits: number; semantic_hits: number; misses: number; read_errors: number;
      write_inserts: number; write_updates: number; false_positives: number;
    };
    return {
      content: [{ type: "text", text: JSON.stringify({
        ...stats,
        total_writes: stats.write_inserts + stats.write_updates,
        hit_rate: stats.reads ? Number(((stats.exact_hits + stats.semantic_hits) / stats.reads).toFixed(4)) : 0,
      }, null, 2) }],
    };
  }
);

server.registerTool(
  "invalidate_cache",
  {
    title: "Invalidate Cache Entries",
    description:
      "Invalidate cached entries by cited file paths, source_tag, git_branch, or expired TTLs.",
    inputSchema: z.object({
      file_paths: z.array(z.string().min(1)).max(1000).optional(),
      source_tag: z.string().min(1).optional(),
      git_branch: z.string().min(1).optional(),
      expired_only: z.boolean().optional(),
    }),
  },
  async ({ file_paths, source_tag, git_branch, expired_only }) => {
    const ids = new Set<string>();
    const now = nowEpoch();

    if (file_paths && file_paths.length > 0) {
      const relPaths = Array.from(new Set(file_paths.map(toRepoRelativePath)));
      for (const id of queryEntryIdsByFilePaths(relPaths)) {
        ids.add(id);
      }
    }

    const normalizedTag = normalizeSourceTag(source_tag);
    if (normalizedTag) {
      const rows = db
        .prepare(`SELECT id FROM cache_entries WHERE source_tag = ?`)
        .all(normalizedTag) as Array<{ id: string }>;
      for (const r of rows) ids.add(r.id);
    }

    if (git_branch) {
      const rows = db
        .prepare(`SELECT id FROM cache_entries WHERE git_branch = ?`)
        .all(git_branch.trim()) as Array<{ id: string }>;
      for (const r of rows) ids.add(r.id);
    }

    if (expired_only) {
      const rows = db
        .prepare(
          `SELECT id FROM cache_entries WHERE expires_at IS NOT NULL AND expires_at <= ?`
        )
        .all(now) as Array<{ id: string }>;
      for (const r of rows) ids.add(r.id);
    }

    const removed = await deleteEntriesByIds(Array.from(ids));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ invalidated_entries: removed }, null, 2),
        },
      ],
    };
  }
);

function truncateQuestion(text: string): string {
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

server.registerTool(
  "promote_cache_entries",
  {
    title: "Promote Cache Entries",
    description:
      "Promote branch/worktree-scoped entries for a merged branch to repository scope. Run from the merge target branch after merging; only entries whose cited files still verify against the current worktree are promoted.",
    inputSchema: z.object({
      source_branch: z.string().min(1).max(200),
      dry_run: z.boolean().optional().default(false),
    }),
  },
  async ({ source_branch, dry_run }) => {
    const git = resolveGitContext(REPO_ROOT);
    const sourceBranch = source_branch.trim();
    const now = nowEpoch();

    if (git.branchLabel === sourceBranch) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: false,
                reason: "source_branch_is_current_branch",
                source_branch: sourceBranch,
                current_branch: git.branchLabel,
                hint: "Check out the merge target branch before promoting.",
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const candidates = db
      .prepare(
        `SELECT id, prompt_hash, prompt_text, answer_text, category, evidence_type, source_tag,
                validity_scope, git_branch, worktree_git_dir, embedding_blob, embedding_model,
                embedding_dimensions, last_accessed_at, expires_at
         FROM cache_entries
         WHERE validity_scope IN ('branch','worktree') AND git_branch = ?`
      )
      .all(sourceBranch) as unknown as CacheRow[];

    const skipped: Array<{ entry_id: string; reason: string; question: string }> = [];
    const promotable: Array<{
      row: CacheRow;
      deps: Array<{ file_path: string; snapshot: FileSnapshot }>;
    }> = [];

    for (const row of candidates) {
      const question = truncateQuestion(row.prompt_text);
      if (row.expires_at !== null && now >= row.expires_at) {
        skipped.push({ entry_id: row.id, reason: "expired", question });
        continue;
      }

      const depRows = runReadSnapshot(
        () =>
          db
            .prepare(`SELECT file_path, sha256 FROM entry_file_deps WHERE entry_id = ?`)
            .all(row.id) as Array<{ file_path: string; sha256: string }>
      );
      if (depRows.length === 0) {
        skipped.push({ entry_id: row.id, reason: "no_cited_files", question });
        continue;
      }

      const deps: Array<{ file_path: string; snapshot: FileSnapshot }> = [];
      let stale = false;
      for (const dep of depRows) {
        const snap = await computeFileSnapshot(dep.file_path);
        if (!snap || snap.sha256 !== dep.sha256) {
          stale = true;
          break;
        }
        deps.push({ file_path: dep.file_path, snapshot: snap });
      }
      if (stale) {
        skipped.push({ entry_id: row.id, reason: "stale_files", question });
        continue;
      }
      promotable.push({ row, deps });
    }

    if (dry_run) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                dry_run: true,
                source_branch: sourceBranch,
                current_branch: git.branchLabel,
                promotable_count: promotable.length,
                skipped_count: skipped.length,
                promotable: promotable.map((p) => ({
                  entry_id: p.row.id,
                  scope: p.row.validity_scope,
                  question: truncateQuestion(p.row.prompt_text),
                })),
                skipped,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const promoted: Array<{
      entry_id: string;
      source_entry_id: string;
      question: string;
    }> = [];
    const driftSkipped: Array<{ entry_id: string; reason: string; question: string }> = [];

    await runImmediateWrite(() => {
      const findExisting = db.prepare(
        `SELECT id FROM cache_entries
         WHERE prompt_hash = ? AND category = ? AND source_key = ?
           AND validity_scope = 'repository' AND git_branch = '' AND worktree_git_dir = ''`
      );
      const upsert = db.prepare(
        `INSERT INTO cache_entries (
           id, prompt_hash, prompt_text, answer_text, category, evidence_type,
           source_tag, validity_scope, git_branch, worktree_git_dir,
           embedding_blob, embedding_model, embedding_dimensions,
           created_at, updated_at, last_accessed_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'repository', '', '', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(
           prompt_hash, category, source_key, validity_scope, git_branch, worktree_git_dir
         ) DO UPDATE SET
           prompt_text = excluded.prompt_text,
           answer_text = excluded.answer_text,
           evidence_type = excluded.evidence_type,
           embedding_blob = excluded.embedding_blob,
           embedding_model = excluded.embedding_model,
           embedding_dimensions = excluded.embedding_dimensions,
           updated_at = excluded.updated_at,
           last_accessed_at = excluded.last_accessed_at,
           expires_at = excluded.expires_at`
      );
      const delDeps = db.prepare(`DELETE FROM entry_file_deps WHERE entry_id = ?`);
      const insDep = db.prepare(
        `INSERT INTO entry_file_deps (entry_id, file_path, sha256) VALUES (?, ?, ?)`
      );
      const delEntry = db.prepare(`DELETE FROM cache_entries WHERE id = ?`);
      const bumpInsert = db.prepare(
        `UPDATE cache_statistics SET write_inserts = write_inserts + 1 WHERE id = 1`
      );
      const bumpUpdate = db.prepare(
        `UPDATE cache_statistics SET write_updates = write_updates + 1 WHERE id = 1`
      );

      for (const item of promotable) {
        const question = truncateQuestion(item.row.prompt_text);
        let drift = false;
        for (const dep of item.deps) {
          const verified = resolveVerifiedRegularFileSync(dep.file_path);
          if (
            !verified ||
            verified.size !== dep.snapshot.size ||
            verified.mtimeMs !== dep.snapshot.mtimeMs ||
            verified.ctimeMs !== dep.snapshot.ctimeMs
          ) {
            drift = true;
            break;
          }
        }
        if (drift) {
          driftSkipped.push({ entry_id: item.row.id, reason: "snapshot_drift", question });
          continue;
        }

        const existing = findExisting.get(
          item.row.prompt_hash,
          item.row.category,
          item.row.source_tag ?? ""
        ) as { id: string } | undefined;

        upsert.run(
          crypto.randomUUID(),
          item.row.prompt_hash,
          item.row.prompt_text,
          item.row.answer_text,
          item.row.category,
          item.row.evidence_type,
          item.row.source_tag,
          item.row.embedding_blob,
          item.row.embedding_model,
          item.row.embedding_dimensions,
          now,
          now,
          now,
          item.row.expires_at
        );
        (existing ? bumpUpdate : bumpInsert).run();

        const activeRow = db
          .prepare(
            `SELECT id FROM cache_entries
             WHERE prompt_hash = ? AND category = ? AND source_key = ?
               AND validity_scope = 'repository' AND git_branch = '' AND worktree_git_dir = ''`
          )
          .get(
            item.row.prompt_hash,
            item.row.category,
            item.row.source_tag ?? ""
          ) as { id: string };

        delDeps.run(activeRow.id);
        for (const dep of item.deps) {
          insDep.run(activeRow.id, dep.file_path, dep.snapshot.sha256);
        }

        delEntry.run(item.row.id);
        promoted.push({
          entry_id: activeRow.id,
          source_entry_id: item.row.id,
          question,
        });
      }
    });

    const allSkipped = [...skipped, ...driftSkipped];
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              dry_run: false,
              source_branch: sourceBranch,
              current_branch: git.branchLabel,
              promoted_count: promoted.length,
              skipped_count: allSkipped.length,
              promoted,
              skipped: allSkipped,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "cache_maintenance",
  {
    title: "Cache Maintenance",
    description:
      "Sweep expired TTL entries, prune entries whose cited files are missing or changed, enforce bounded entry count (evicting oldest entries first), checkpoint WAL, and report DB stats.",
    inputSchema: z.object({
      prune_stale_files: z.boolean().optional().default(true),
      max_entries: z.number().int().min(10).max(100000).optional(),
      checkpoint_wal: z.boolean().optional().default(true),
    }),
  },
  async ({ prune_stale_files, max_entries, checkpoint_wal }) => {
    const git = resolveGitContext(REPO_ROOT);
    const now = nowEpoch();
    const budget = max_entries ?? MAX_CACHE_ENTRIES;

    const expiredRows = db
      .prepare(
        `SELECT id FROM cache_entries WHERE expires_at IS NOT NULL AND expires_at <= ?`
      )
      .all(now) as Array<{ id: string }>;
    const toDelete = new Set<string>(expiredRows.map((r) => r.id));

    let staleFileEntries = 0;
    if (prune_stale_files) {
      const allDeps = db
        .prepare(
          `SELECT d.entry_id, d.file_path, d.sha256,
                  c.validity_scope, c.git_branch, c.worktree_git_dir
           FROM entry_file_deps d
           JOIN cache_entries c ON c.id = d.entry_id`
        )
        .all() as Array<{
        entry_id: string;
        file_path: string;
        sha256: string;
        validity_scope: ValidityScope;
        git_branch: string;
        worktree_git_dir: string;
      }>;

      const depsByEntry = new Map<
        string,
        Array<{ file_path: string; sha256: string }>
      >();
      for (const d of allDeps) {
        if (toDelete.has(d.entry_id)) continue;
        if (!isScopeCompatible(d, git)) continue;
        const list = depsByEntry.get(d.entry_id) ?? [];
        list.push({ file_path: d.file_path, sha256: d.sha256 });
        depsByEntry.set(d.entry_id, list);
      }

      const hashCache = new Map<string, Promise<string | null>>();
      const getCachedHash = (filePath: string): Promise<string | null> => {
        let p = hashCache.get(filePath);
        if (!p) {
          p = computeFileHash(filePath);
          hashCache.set(filePath, p);
        }
        return p;
      };

      for (const [entryId, deps] of depsByEntry.entries()) {
        let valid = true;
        for (const dep of deps) {
          const currentHash = await getCachedHash(dep.file_path);
          if (!currentHash || currentHash !== dep.sha256) {
            valid = false;
            break;
          }
        }
        if (!valid) {
          toDelete.add(entryId);
          staleFileEntries += 1;
        }
      }
    }

    const expiredOrStaleRemoved = await deleteEntriesByIds(Array.from(toDelete));

    const evictedForBudget = await runImmediateWrite(() =>
      evictExcessEntries(budget)
    );

    let walCheckpoint: unknown = null;
    if (checkpoint_wal) {
      walCheckpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get();
    }

    const remainingRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM cache_entries`)
      .get() as { cnt: number };

    let dbBytes = 0;
    try {
      dbBytes = (await fs.stat(DB_PATH)).size;
    } catch {
      dbBytes = 0;
    }

    let walBytes = 0;
    try {
      walBytes = (await fs.stat(`${DB_PATH}-wal`)).size;
    } catch {
      walBytes = 0;
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              db_path: DB_PATH,
              db_bytes: dbBytes,
              wal_bytes: walBytes,
              expired_candidates: expiredRows.length,
              stale_file_entries_found: staleFileEntries,
              removed_expired_or_stale: expiredOrStaleRemoved,
              evicted_for_budget: evictedForBudget,
              budget_max_entries: budget,
              remaining_entries: remainingRow.cnt,
              wal_checkpoint: walCheckpoint,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

export {
  hasVersionQualifier,
  parseNumericEnv,
  passesCompatibilityGuard,
  toRepoRelativePath,
};

async function main(): Promise<void> {
  db = await initializeDatabase(DB_PATH);

  if (await runInvalidateCli()) {
    closeDatabase();
    return;
  }

  const transport = new StdioServerTransport();
  transport.onclose = () => {
    closeDatabase();
  };
  process.once("SIGINT", () => {
    closeDatabase();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    closeDatabase();
    process.exit(0);
  });

  await server.connect(transport);
}

const isEntrypoint = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return (
      fsSync.realpathSync(entryArg) ===
      fsSync.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(entryArg) === fileURLToPath(import.meta.url);
  }
})();

if (isEntrypoint) {
  await main();
}
