#!/usr/bin/env zsh
set -euo pipefail

main() {
  (( $# == 0 )) && return 0

  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0

  local repo_root git_common_dir cache_db
  repo_root="${$(git rev-parse --show-toplevel):A}"
  git_common_dir="${$(git rev-parse --git-common-dir):A}"
  cache_db="${CACHE_DB_PATH:-$git_common_dir/semantic-cache.sqlite}"

  # Update this path to your semantic cache MCP project directory
  local mcp_server_dir="${SEMANTIC_CACHE_MCP_DIR:-/path/to/repo-semantic-cache-mcp}"
  local mcp_entry_js="$mcp_server_dir/dist/index.js"

  # Exit silently if no cache database has been created yet
  [[ -f "$cache_db" ]] || return 0

  if [[ ! -f "$mcp_entry_js" ]]; then
    print -u2 -- "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [semantic-cache] Missing built MCP entrypoint $mcp_entry_js (run npm run build)"
    return 0
  fi

  local err_out exit_code=0
  if [[ "${1:-}" == "--stdin" ]]; then
    if ! err_out=$(REPO_ROOT="$repo_root" CACHE_DB_PATH="$cache_db" node "$mcp_entry_js" --invalidate-files-stdin 2>&1 >/dev/null); then
      exit_code=$?
      print -u2 -- "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [semantic-cache] Invalidation failed (exit=$exit_code, repo=$repo_root, db=$cache_db): $err_out"
    fi
  else
    if ! err_out=$(printf '%s\0' "$@" | REPO_ROOT="$repo_root" CACHE_DB_PATH="$cache_db" node "$mcp_entry_js" --invalidate-files-stdin 2>&1 >/dev/null); then
      exit_code=$?
      print -u2 -- "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [semantic-cache] Invalidation failed (exit=$exit_code, repo=$repo_root, db=$cache_db): $err_out"
    fi
  fi
}

main "$@"
