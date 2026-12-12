# Semantic Cache Instructions

The local semantic cache provides previously verified knowledge. Treat cache hits as retrieval candidates, not proof of current correctness.

## Querying

Query `query_semantic_cache` before extensive exploration for repository architecture (`architecture`), build and test workflows (`workflow`), external API contracts (`api-docs`), and previously diagnosed compiler or integration errors (`error`). API documentation queries require a versioned `source_tag`, such as `stripe:2026-02`.

Do not use cached knowledge as a substitute for inspecting current source when correctness depends on implementation details or transitive dependencies, authentication or authorization, payments, database schemas or migrations, runtime configuration, environment variables, feature flags, branch-specific behavior, or uncommitted changes. Treat semantic matches more cautiously than exact matches; similarity does not establish equivalent answers.

## Storing

Use `store_semantic_cache` only for concise, reusable knowledge that has been explicitly verified. Set `evidence_type` accurately: `source_verified` for directly inspected implementation, `documentation_verified` for checked external documentation, and `test_verified` for passing tests or reproducible diagnostics.

Choose `validity_scope` deliberately:

- `repository` for stable architecture and workflows whose cited files match across branches.
- `branch` for branch-specific designs or behavior.
- `worktree` for in-progress, worktree-specific state.
- `external` for third-party API or SDK contracts; include a versioned `source_tag` and suitable TTL.

Include all relevant source, configuration, schema, and implementation files in `cited_files` using repository-relative paths. Cited files do not represent the full transitive dependency graph. Do not store speculation, unverified assumptions, raw file dumps, in-progress patches, or temporary IDs, credentials, or tokens.

## Using Cache Hits

Check the entry's category, evidence type, validity scope, and source tag, and whether the current question adds constraints. Inspect current source when implementation or behavioral correctness matters. If current code, tests, or compiler output contradict an entry, call `invalidate_cache` with a matching cited file path, `source_tag`, or `git_branch` when available. If none can identify the entry, do not rely on it; maintenance can prune expired entries and stale cited files. A semantic cache hit alone never authorizes a multi-file implementation change.

## Promoting Merged Knowledge

`branch` and `worktree` entries do not automatically become visible on the merge target. After merging a feature branch and checking out the target branch (e.g. `main`), call `promote_cache_entries` with `source_branch` set to the merged branch's local name. Only entries whose `cited_files` still hash-match the current worktree are re-scoped to `repository`; expired, uncited, and stale entries are skipped and reported. Use `dry_run: true` first to preview. Never promote while still on the source branch.

## Maintenance

Use `cache_maintenance` to clean stale entries or check cache health. It always removes expired entries. By default, it also removes entries whose cited files are missing or changed, enforces the configured `MAX_CACHE_ENTRIES` limit, checkpoints the WAL, and reports database statistics.

- Set `prune_stale_files: false` to skip cited-file checks.
- Set `max_entries` to override the entry limit for that run (minimum 10); eviction starts with the least recently accessed entries, then older updates.
- Set `checkpoint_wal: false` to skip the WAL checkpoint.

## Feedback and Statistics

When a semantic result is irrelevant or incorrect, call `report_cache_false_positive` with its returned `entry_id` and a brief reason so cache quality can be measured. Use `cache_statistics` to inspect cumulative reads, exact and semantic hits, misses, inserted and updated entries, false-positive reports, and hit rate; counters persist in the shared SQLite cache across server restarts.
