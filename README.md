# repo-semantic-cache-mcp

Local SQLite (`node:sqlite` + WAL) and Ollama (`nomic-embed-text`) semantic cache MCP server built for Claude Code across multi-worktree Git repositories.

## Setup

1. Install dependencies and build:
   ```zsh
   npm install
   npm run build
   ```

2. Ensure Ollama has `nomic-embed-text` pulled:
   ```zsh
   ollama pull nomic-embed-text
   ```

3. Run the adversarial test suite:
   ```zsh
   npm test
   ```

4. Install the Zsh Git hooks into your repository's shared `.git/hooks` directory (update `mcp_server_dir` inside `hooks/invalidate-semantic-cache.zsh` first):
   ```zsh
   hooks_dir="${$(git -C /path/to/your/repo rev-parse --git-common-dir):A}/hooks"
   cp hooks/* "$hooks_dir/"
   chmod +x "$hooks_dir/invalidate-semantic-cache.zsh" "$hooks_dir/post-checkout" "$hooks_dir/post-merge" "$hooks_dir/post-rewrite"
   ```

5. Append `CLAUDE.md` to your target repository's `CLAUDE.md` and register `dist/index.js` as a stdio MCP server in Claude Code.
