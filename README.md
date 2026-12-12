# repo-semantic-cache-mcp

Local SQLite (`node:sqlite` + WAL) and Ollama (`nomic-embed-text`) semantic cache MCP server built for Claude Code across multi-worktree Git repositories.

Cache hits are retrieval candidates, not proof of correctness. See `CLAUDE.md` / `AGENTS.md` for the agent usage policy and `architecture_decisions_repo_semantic_cache_mcp.md` for the design rationale.

## Requirements

- Node.js `>=22.18` (for `node:sqlite` and type stripping in tests)
- Ollama running locally with the embedding model pulled:

  ```zsh
  ollama pull nomic-embed-text
  ```

## Setup

1. Install dependencies and build:

   ```zsh
   npm install
   npm run build
   ```

2. Run the adversarial test suite (optional but recommended):

   ```zsh
   npm test
   ```

3. Register `dist/index.js` as a stdio MCP server (see [Running for real](#running-for-real)).

4. Install the Zsh Git hooks into your repository's shared `.git/hooks` directory. The hooks locate the built MCP entrypoint via the `SEMANTIC_CACHE_MCP_DIR` environment variable (or the `mcp_server_dir` default inside `hooks/invalidate-semantic-cache.zsh`), so set one of those to this repo's absolute path before installing:

   ```zsh
   hooks_dir="${$(git -C /path/to/your/repo rev-parse --git-common-dir):A}/hooks"
   cp hooks/* "$hooks_dir/"
   chmod +x "$hooks_dir/invalidate-semantic-cache.zsh" "$hooks_dir/post-checkout" "$hooks_dir/post-merge" "$hooks_dir/post-rewrite"
   ```

5. Append `CLAUDE.md` to your target repository's `CLAUDE.md` so agents know when to query/store cache entries.

## MCP tools

- `query_semantic_cache` — exact-first, then embedding similarity with category/`source_tag` isolation, compatibility guards, and pre-return freshness revalidation.
- `store_semantic_cache` — idempotent upsert keyed by `(prompt_hash, category, source_tag, validity_scope, git_branch, worktree_git_dir)` with `evidence_type`, `cited_files` hashes, and optional `ttl_seconds`.
- `invalidate_cache` — delete entries by `file_paths`, `source_tag`, `git_branch`, or `expired_only`.
- `promote_cache_entries` — after merging a branch, re-verify that branch's `branch`/`worktree` entries against the current worktree and re-scope the survivors to `repository` (`dry_run: true` to preview). Refuses to run while still on the source branch.
- `cache_maintenance` — sweep expired entries, prune stale cited files (scoped to the invoking worktree/branch), enforce `MAX_CACHE_ENTRIES` via LRU eviction, checkpoint WAL, and report DB stats.
- `cache_statistics` — cumulative reads, hits, misses, writes, false positives, and hit rate.
- `report_cache_false_positive` — record that a returned entry was irrelevant or wrong.

## Configuration (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `REPO_ROOT` | `process.cwd()` | Repository root used for Git context and cited-file resolution. |
| `CACHE_DB_PATH` | `<git-common-dir>/semantic-cache.sqlite` | SQLite database path (shared across worktrees by default). |
| `EMBEDDING_URL` | `http://127.0.0.1:11434/api/embed` | Ollama `/api/embed` endpoint. |
| `EMBEDDING_MODEL` | `nomic-embed-text` | Embedding model name (stored per entry; mismatches are skipped). |
| `EMBEDDING_TIMEOUT_MS` | `5000` | Embedding request timeout. |
| `SIMILARITY_THRESHOLD` | `0.88` | Minimum cosine similarity for semantic hits (also per-query `min_similarity`, min `0.8`). |
| `DEFAULT_DOC_TTL_SECONDS` | `604800` (7d) | TTL applied to entries with no `cited_files` or `external` scope. |
| `MAX_CANDIDATE_SCAN` | `500` | Max compatible rows scanned per semantic query. |
| `MAX_CACHE_ENTRIES` | `2000` | Global entry budget; enforced on store and maintenance (LRU eviction). |
| `SEMANTIC_CACHE_MCP_DIR` | `/path/to/repo-semantic-cache-mcp` | Hooks only: absolute path to this repo (must contain `dist/index.js`). |

All numeric variables are validated at startup and the process fails fast on empty, non-numeric, or out-of-range values.

## CLI modes

```zsh
node dist/index.js                              # start the stdio MCP server
node dist/index.js --invalidate-files README.md src/index.ts   # invalidate by cited path (argv)
node dist/index.js --invalidate-files-stdin     # NUL-delimited paths on stdin (used by hooks)
```

Hook/CLI invalidation and `cache_maintenance` stale-file pruning are scoped to entries compatible with the invoking worktree/branch, so automation in one worktree does not delete entries owned by sibling worktrees.

## Running for real

1. Build and pull the model:

   ```zsh
   cd /path/to/repo-semantic-cache-mcp
   npm install && npm run build
   ollama pull nomic-embed-text
   ```

2. Sanity-check the server and hooks:

   ```zsh
   npm test
   ```

3. Register the MCP server. For Claude Code, either:

   ```zsh
   claude mcp add repo-semantic-cache --scope user -- \
     node /path/to/repo-semantic-cache-mcp/dist/index.js
   ```

   or add to the project's `.mcp.json`:

   ```json
   {
     "mcpServers": {
       "repo-semantic-cache": {
         "command": "node",
         "args": ["/path/to/repo-semantic-cache-mcp/dist/index.js"],
         "env": {
           "REPO_ROOT": "/path/to/your/repo",
           "EMBEDDING_URL": "http://127.0.0.1:11434/api/embed"
         }
       }
     }
   }
   ```

   `REPO_ROOT` is optional when the server is launched with the target repo as its working directory; `CACHE_DB_PATH` defaults to the shared `<git-common-dir>/semantic-cache.sqlite`.

4. (Optional) Install the Git hooks as in step 4 above so checkouts/merges/rewrites opportunistically invalidate entries whose cited files changed. Set `SEMANTIC_CACHE_MCP_DIR=/path/to/repo-semantic-cache-mcp` in your shell profile so hooks can find `dist/index.js`.

5. In the target repo, append `CLAUDE.md` so agents query before exploration and store only verified knowledge.

The database is created/migrated automatically on first launch (schema version 2, WAL mode, `busy_timeout=5000`). Do not delete an existing `semantic-cache.sqlite`; startup migrations are transactional and reject newer schema versions.
