# Architectural Decision Record: `repo-semantic-cache-mcp`

**Status:** Implemented (v0.6.0 Baseline)  
**Target Environment:** Claude Code (Claude Opus) on macOS (ARM64 / Zsh), Node.js ESM (`>=22.18.0`), `node:sqlite`, Ollama (`nomic-embed-text`)  
**Scope:** Local, multi-worktree Git repositories  

---

## 1. Core Architectural Philosophy

### Decision: Optimize for Precision Over Hit Rate
- **Context:** In an agentic coding workflow, a false-negative cache miss merely costs a few local file reads. A false-positive cache hit can cause Claude Opus to write broken multi-file code based on stale, branch-mismatched, or semantically inverted assumptions.
- **Decision:** Treat cache hits as **qualified retrieval candidates with provenance**, never as authoritative truth. Prefer returning a conservative `miss` whenever compatibility, scope, or file state is ambiguous.

### Decision: Shared SQLite Database via `--git-common-dir`
- **Context:** Linked Git worktrees each have their own `.git` file pointing to `.git/worktrees/<name>`, while sharing repository history and hooks via `--git-common-dir`.
- **Decision:** Default `CACHE_DB_PATH` to `$(git rev-parse --git-common-dir)/semantic-cache.sqlite`. Resolve three distinct Git paths dynamically (`--show-toplevel`, `--git-common-dir`, `--absolute-git-dir`) so unchanged repository knowledge and external API documentation carry across worktrees without cross-worktree path corruption.
- **Escape Hatch:** Support `CACHE_DB_PATH` overrides if per-worktree isolation is ever required for highly divergent parallel branches.

---

## 2. Storage, Concurrency, and Persistence

### Decision: SQLite in WAL Mode with `BEGIN IMMEDIATE` and Bounded Retries
- **Context:** Multiple MCP server processes (across active worktrees) and short-lived CLI hook invocations (`--invalidate-files`) read and write concurrently.
- **Decision:**
  - Set `PRAGMA busy_timeout = 5000;` **first** on connection open, before any potentially contentious pragmas.
  - Query `PRAGMA journal_mode;` and only issue `PRAGMA journal_mode = WAL;` if not already in WAL mode, avoiding unnecessary write locks on every process startup.
  - Keep `query_semantic_cache` free of entry-content mutations—no `hit_count` or answer rewrites during queries. Hits refresh `last_accessed_at` (second granularity, failure-tolerant) to drive LRU eviction, and every read outcome increments the `cache_statistics` counters; both are small `BEGIN IMMEDIATE` writes isolated from the read path.
  - Wrap all mutations (`store_semantic_cache`, `invalidate_cache`, `cache_maintenance`, and hook deletions) in `BEGIN IMMEDIATE` transactions with exponential backoff and random jitter on `SQLITE_BUSY` / `SQLITE_LOCKED`.

### Decision: Versioned Schema and Logical Idempotency
- **Context:** Re-storing the same verified answer shouldn't create duplicate rows or nondeterministic exact-match lookups.
- **Decision:** Track schema version `2` in `PRAGMA user_version`, centrally defined by the application. Startup takes `BEGIN IMMEDIATE`, applies ascending migrations transactionally, and rejects databases with a newer version. SQLite `busy_timeout=5000` and bounded busy retries serialize simultaneous MCP/hook initialization. `journal_mode=WAL` is set only when needed. Schema v2 adds `cache_statistics` (cumulative read/write/hit counters) and `cache_feedback` (false-positive reports) alongside the v1 entry/dependency tables.
- **Decision:** Enforce uniqueness over `(prompt_hash, category, source_key, validity_scope, git_branch, worktree_git_dir)`. `source_key` is a stored generated column using `COALESCE(source_tag, '')` (minimum SQLite 3.31.0). All identity columns are non-null. Repository and external scopes normalize both Git fields to `''`; branch normalizes worktree to `''`; worktree requires both values. Database CHECK constraints reject invalid combinations. Scope remains part of identity, keeping external entries distinct from repository entries.
- **Migration:** Version 1 rebuilds the legacy tables in one transaction, preserving content, provenance fields, timestamps, embeddings, and winning-row dependencies; version 2 then adds the statistics and feedback tables in the same transactional migration chain. Duplicate keys are consolidated by newest `updated_at`, then lowest `id`; differing answers are reported to stderr. Unsupported or malformed schemas fail with an actionable error and the transaction rolls back. Existing database files are restricted to owner read/write permissions where supported.
- **Upsert:** Store operations use the unique key as the `ON CONFLICT` target, preserve the original `created_at`, and replace `updated_at` on successful update. Exact retrieval remains deterministic.

### Decision: `Float32` BLOBs with Model & Dimension Metadata
- **Context:** Storing embeddings as JSON arrays wastes disk space, slows parsing, and risks cross-model vector comparison if the local Ollama model changes.
- **Decision:**
  - Serialize validated, finite embedding arrays as compact `Float32` `BLOB`s (`3,072` bytes for 768 dimensions).
  - Persist `embedding_model` and `embedding_dimensions` per row and filter SQL candidates by exact model and dimension match before computing cosine similarity.
  - Reject malformed or non-finite vectors at ingestion and skip corrupted blobs gracefully during scans so one bad row never breaks retrieval.

---

## 3. Validity Model & Provenance

### Decision: Separate Evidence Classification from Validity Scope
- **Context:** A simple boolean (`branch_scoped`) and uncategorized file hashes conflate *how* a fact was verified with *where/when* it remains valid.
- **Decision:** Require explicit metadata on every stored entry:
  - **`evidence_type`:** `"source_verified"` | `"documentation_verified"` | `"test_verified"`.
  - **`validity_scope`:**
    - `"repository"`: Shared architecture, utilities, and workflows valid wherever `cited_files` match.
    - `"branch"`: Feature-branch designs or refactors isolated to `git_branch`.
    - `"worktree"`: Local setup or worktree-specific state isolated to both `worktree_git_dir` and `git_branch`.
    - `"external"`: Third-party API/SDK contracts governed by versioned `source_tag` and TTL.
  - **Detached `HEAD` Handling:** Resolve `git rev-parse --abbrev-ref HEAD`; when `"HEAD"` is returned, bind to `detached:<short-sha>` rather than allowing all detached worktrees to collide under `"HEAD"`.
  - **Promotion:** `branch`/`worktree` entries never auto-promote. The explicit `promote_cache_entries` tool re-verifies every `cited_files` SHA-256 against the *current* (post-merge) worktree and upserts survivors as `repository` scope, deleting the source rows. It refuses to run while still on the source branch, skips expired/uncited/stale entries, supports `dry_run`, and revalidates file stat identity inside the write transaction—mirroring store-time drift checks.

### Decision: Strict Namespace & Version Isolation
- **Context:** Optional categories or unversioned API tags allow architecture queries to match API docs or stale SDK versions.
- **Decision:**
  - Require `category` (`"architecture" | "api-docs" | "error" | "workflow"`) on all queries and stores.
  - Require a version/date-qualified `source_tag` (e.g., `"stripe:2026-02"`, `"github:v3"`) for all `"api-docs"` and `"external"` entries on both store and query paths.

---

## 4. Retrieval Pipeline & False-Positive Guards

### Decision: Exact-First Lookup Before Semantic Embedding
- **Decision:** Normalize whitespace (`normalizePrompt`), compute SHA-256 (`prompt_hash`), and check for an exact database match first—avoiding an HTTP round-trip to Ollama whenever the normalized question was already answered.

### Decision: Symmetric Material-Token and Polarity Guards
- **Context:** High cosine similarity (`>= 0.88`) does not guarantee answer equivalence—embeddings routinely conflate `enable` vs. `disable`, `sync` vs. `async`, `required` vs. `optional`, or `v1` vs. `v2`, and substring matching confuses tokens like `1` and `10`.
- **Decision:** Apply a two-way compatibility check on semantic candidates:
  - **Polarity & Negation Check:** Reject if one prompt contains negation markers (`not`, `never`, `without`, etc.) or opposite qualifiers (`enable`/`disable`, `allow`/`deny`, `sync`/`async`, `required`/`optional`, `authenticated`/`unauthenticated`, `idempotent`/`non-idempotent`, etc.) absent from the other.
  - **Bidirectional Token Check:** Extract concrete identifiers, numbers, and version strings (`MATERIAL_TOKEN_RE`) and require exact set equality in **both** directions (no substring fallback, and no bypassing the guard when the incoming question omits qualifiers).

### Decision: Pre-Return Freshness Revalidation & Snapshot Recheck
- **Context:** Async file hashing and embedding requests introduce Time-of-Check to Time-of-Use (TOCTOU) windows.
- **Decision:**
  - **On Query:** Read the candidate row and its `entry_file_deps` inside a single `BEGIN DEFERRED` snapshot, then confirm the row still exists, has not passed `expires_at`, matches the current worktree/branch scope, and passes live SHA-256 verification on all `cited_files` before returning.
  - **On Store:** Hash `cited_files` (with `realpath` canonicalization, regular-file and size checks) *before* `BEGIN IMMEDIATE` to keep disk I/O outside the write lock, then revalidate file stat identity inside the transaction and abort on snapshot drift.

---

## 5. Git Hooks, Maintenance & Granularity Trade-Offs

### Decision: Whole-File SHA-256 as Source of Truth; Git Hooks as Opportunistic Cleanup
- **Context:** Git hooks cannot intercept every working-tree mutation (`git reset`, `git cherry-pick`, `git stash pop`, `git clean`, `git restore`, or uncommitted edits), and AST/graph dependency tracking adds maintenance overhead without capturing runtime config, env vars, or dynamic dispatch.
- **Decision:**
  - Rely on **live whole-file SHA-256 + TTL revalidation** at query time for correctness.
  - Use hardened Zsh hooks (`post-checkout`, `post-merge`, `post-rewrite` calling `invalidate-semantic-cache.zsh`) strictly for **opportunistic cleanup**:
    - Wrap all Zsh scripts in `main()` functions (avoiding top-level `local` errors under `set -euo pipefail`).
    - Read NUL-delimited paths (`git diff --name-only -z`, plus a `--invalidate-files-stdin` CLI mode) to safely handle spaces, special characters, and large diffs without hitting `ARG_MAX`.
    - Scope hook-driven and `cache_maintenance` stale-file invalidation to entries compatible with the invoking worktree/branch (`isScopeCompatible`), so automation in one worktree never deletes `branch`/`worktree` entries owned by sibling worktrees.
    - Log hook failures with UTC timestamps to `stderr` rather than silently swallowing errors.
  - Defer symbol-level AST hashing or Graphify reverse-caller expansion unless real-world usage demonstrates high miss churn on large files.

### Decision: Explicit `cache_maintenance` Lifecycle Tool
- **Decision:** Provide a dedicated `cache_maintenance` MCP tool to sweep expired TTL entries, prune rows whose cited files were deleted or modified offline, enforce a bounded entry budget (`MAX_CACHE_ENTRIES`, evicting least-recently-accessed entries first via `last_accessed_at` with `updated_at` fallback), and run `PRAGMA wal_checkpoint(TRUNCATE)` while reporting `busy` status and DB/WAL byte sizes.

---

## 6. Agent Governance (`CLAUDE.md`)

### Decision: Conservative Usage Policy for Claude Opus
- **Decision:** Instruct Claude Opus to:
  - Query before multi-file exploration or external API doc lookups, always supplying `category` and versioned `source_tag`.
  - Never rely on a semantic hit alone to authorize multi-file code modifications or skip inspecting authentication, authorization, schemas, migrations, or runtime config.
  - Only store verified, distilled facts with complete `cited_files` and accurate `evidence_type` / `validity_scope`, and immediately invoke `invalidate_cache` if tests or execution contradict a cached entry.
