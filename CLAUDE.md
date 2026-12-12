## Local Semantic Cache (`repo-semantic-cache`)

The SQLite database uses schema version 2. Keep `node:sqlite` on Node.js >=22.18 (SQLite >=3.31 for generated columns). Application startup applies transactional migrations and rejects newer database versions; do not reset or manually recreate an existing cache database.

The semantic cache provides previously verified knowledge. Cache hits are retrieval candidates, not proof of current correctness.

### When to Query (`query_semantic_cache`)
Query before extensive exploration when investigating:
- Repository architecture and module boundaries (`category: "architecture"`).
- Build and test workflows (`category: "workflow"`).
- External API contracts and integration patterns (`category: "api-docs"`, always include a versioned `source_tag` such as `"stripe:2026-02"`).
- Previously diagnosed compiler and integration errors (`category: "error"`).

Do not use cached knowledge as a substitute for inspecting current source when correctness depends on:
- Implementation details or transitive dependencies.
- Authentication, authorization, payments, or database schemas/migrations.
- Runtime configuration, environment variables, or feature flags.
- Branch-specific behavior or uncommitted working-tree changes.

Treat semantic matches more cautiously than exact matches—a high similarity score does not establish that two questions have equivalent answers.

### When to Store (`store_semantic_cache`)
Only store concise, reusable knowledge that has been explicitly verified.

- **Classify `evidence_type` accurately:**
  - `"source_verified"`: Directly inspected implementation files.
  - `"documentation_verified"`: Verified external API/SDK documentation.
  - `"test_verified"`: Demonstrated by passing tests or reproducible diagnostics.
- **Choose `validity_scope` intentionally:**
  - `"repository"`: Stable architecture, shared utilities, and build/test workflows whose cited files match across branches.
  - `"branch"`: Feature-branch designs, refactors, or branch-specific behavior that would mislead work on `main` or other branches.
  - `"worktree"`: In-progress local setups or worktree-specific state.
  - `"external"`: Third-party API/SDK contracts (requires a versioned `source_tag` and appropriate `ttl_seconds`).
- **Cite dependencies completely:** Pass all relevant source, config, schema, and implementation files in `cited_files` (repo-relative paths). Do not assume cited files cover the entire transitive dependency graph.
- **Never store:** Speculative conclusions, unverified assumptions, raw file dumps, in-progress patches, or temporary IDs/credentials/tokens.

### When a Cache Hit Is Returned
1. Check its `category`, `evidence_type`, `validity_scope`, and `source_tag` compatibility.
2. Check whether the current question introduces additional constraints or qualifiers.
3. Inspect current source files when implementation or behavioral correctness matters.
4. If current code, tests, or compiler output contradict an entry, call `invalidate_cache` using a matching cited file path, `source_tag`, or `git_branch` when available. If none can identify it, do not rely on the entry; maintenance can prune expired entries and stale cited files.
5. Never allow a semantic cache hit alone to authorize a multi-file implementation change.

### Promoting Merged Knowledge (`promote_cache_entries`)
`branch` and `worktree` entries stay invisible on the merge target after a merge. Once the feature branch is merged and you are on the target branch, call `promote_cache_entries` with `source_branch` set to the merged branch name. Entries whose `cited_files` still verify against the current worktree are re-scoped to `repository` and remain visible everywhere; stale or expired entries are skipped. Preview with `dry_run: true` first, and never promote while still on the source branch.

### Cache Maintenance (`cache_maintenance`)
Run maintenance when cleaning stale entries or checking cache health. It always removes expired entries; by default it also removes entries whose cited files are missing or changed, enforces the configured `MAX_CACHE_ENTRIES` limit, checkpoints the WAL, and reports database statistics.

- Use `prune_stale_files: false` to skip cited-file checks.
- Set `max_entries` to change the entry limit for this run (minimum 10); excess entries are evicted oldest first.
- Use `checkpoint_wal: false` to skip the WAL checkpoint.

When a semantic result is irrelevant or incorrect, call `report_cache_false_positive` with its returned `entry_id` and a brief reason so cache quality can be measured.

### Cache Statistics (`cache_statistics`)
Use `cache_statistics` to inspect cumulative reads, exact and semantic hits, misses, inserted and updated entries, false-positive reports, and hit rate. Counters persist in the shared SQLite cache across server restarts.
