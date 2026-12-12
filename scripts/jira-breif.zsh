#!/usr/bin/env zsh
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: jira-brief.zsh <ISSUE-KEY> [options]

Options:
  --stage <implementation|review|pr-review>  Tailor output fields (default: implementation)
  --max-age <seconds>                        Cache TTL before re-fetching (default: 1800)
  --comments <count>                         Number of recent comments to include (default: 5)
  --refresh                                  Force live fetch from Jira
  --out <path>                               Also write brief to an explicit file path
  -h, --help                                 Show help
EOF
}

main() {
  (( $# == 0 )) && { usage >&2; return 1; }

  local issue_key=""
  local stage="implementation"
  local max_age=1800
  local comment_limit=5
  local force_refresh=0
  local out_path=""

  while (( $# > 0 )); do
    case "$1" in
      -h|--help)
        usage
        return 0
        ;;
      --stage)
        stage="${2:?Missing value for --stage}"
        shift 2
        ;;
      --max-age)
        max_age="${2:?Missing value for --max-age}"
        shift 2
        ;;
      --comments)
        comment_limit="${2:?Missing value for --comments}"
        shift 2
        ;;
      --refresh)
        force_refresh=1
        shift
        ;;
      --out)
        out_path="${2:?Missing value for --out}"
        shift 2
        ;;
      -*)
        print -u2 -- "Unknown option: $1"
        usage >&2
        return 1
        ;;
      *)
        if [[ -z "$issue_key" ]]; then
          issue_key="${1:u}"
        else
          print -u2 -- "Unexpected argument: $1"
          return 1
        fi
        shift
        ;;
    esac
  done

  [[ -n "$issue_key" ]] || { print -u2 -- "Issue key is required."; return 1; }

  case "$stage" in
    implementation|review|pr-review) ;;
    *)
      print -u2 -- "Invalid --stage '$stage' (expected: implementation, review, pr-review)"
      return 1
      ;;
  esac

  [[ "$comment_limit" == <-> && "$max_age" == <-> ]] || {
    print -u2 -- "Error: --comments and --max-age must be non-negative integers."
    return 1
  }
  (( comment_limit >= 0 && max_age >= 0 )) || {
    print -u2 -- "Error: --comments and --max-age must be non-negative integers."
    return 1
  }
  comment_limit=$(( 10#$comment_limit ))
  max_age=$(( 10#$max_age ))

  command -v jq >/dev/null 2>&1 || { print -u2 -- "Error: 'jq' not found in PATH."; return 1; }

  local cache_dir
  if git rev-parse --git-common-dir >/dev/null 2>&1; then
    cache_dir="${$(git rev-parse --git-common-dir):A}/jira-briefs"
  else
    cache_dir="${TMPDIR:-/tmp}/jira-briefs"
  fi
  mkdir -p "$cache_dir"

  local raw_cache="$cache_dir/${issue_key}.json"
  local now epoch_mtime age
  now=$(date +%s)

  local need_fetch=1
  if (( force_refresh == 0 )) && [[ -f "$raw_cache" ]]; then
    epoch_mtime=$(stat -f %m "$raw_cache" 2>/dev/null || echo 0)
    age=$(( now - epoch_mtime ))
    if (( age < max_age )) && jq -e . "$raw_cache" >/dev/null 2>&1; then
      need_fetch=0
    fi
  fi

  if (( need_fetch == 1 )); then
    command -v acli >/dev/null 2>&1 || { print -u2 -- "Error: 'acli' not found in PATH."; return 1; }
    local tmp_json="$raw_cache.tmp.$$"
    # Request only core fields to keep the raw payload small
    if ! acli jira workitem view "$issue_key" \
      --fields "summary,status,issuetype,priority,labels,components,updated,description,comment" \
      --json > "$tmp_json"; then
      rm -f "$tmp_json"
      print -u2 -- "Error: Failed to fetch $issue_key via acli."
      return 1
    fi
    mv "$tmp_json" "$raw_cache"
  fi

  local rendered
  rendered=$(jq -r \
    --arg issue_key "$issue_key" \
    --arg stage "$stage" \
    --argjson comment_limit "$comment_limit" '
    # Recursively flatten Atlassian Document Format (ADF) or plain strings into clean text
    def adf_to_text:
      if . == null then ""
      elif type == "string" then .
      elif type == "array" then (map(adf_to_text) | join(""))
      elif type == "object" then
        if .type == "text" then (.text // "")
        elif .type == "hardBreak" then "\n"
        elif .type == "mention" then ("@" + (.attrs.text // "user"))
        elif .type == "inlineCard" then (.attrs.url // "")
        elif .type == "codeBlock" then
          "\n```" + (.attrs.language // "") + "\n" + ((.content // []) | adf_to_text) + "\n```\n"
        elif .type == "listItem" then
          "- " + ((.content // []) | adf_to_text | gsub("^\\s+|\\s+$"; "")) + "\n"
        elif (.type == "paragraph" or .type == "heading" or .type == "blockquote") then
          ((.content // []) | adf_to_text) + "\n"
        else
          ((.content // []) | adf_to_text)
        end
      else ""
      end;

    def clean_text:
      adf_to_text
      | gsub("\r\n"; "\n")
      | gsub("\n{3,}"; "\n\n")
      | gsub("^[ \t\n]+|[ \t\n]+$"; "");

    (.fields // .) as $f
    | ($f.summary // "No summary") as $summary
    | ($f.status.name // "Unknown") as $status
    | ($f.issuetype.name // "Issue") as $itype
    | ($f.priority.name // "Unspecified") as $prio
    | ($f.updated // "unknown") as $updated
    | (($f.labels // []) | join(", ")) as $labels
    | (($f.description | clean_text) | if length > 3500 then .[0:3500] + "\n...[truncated]" else . end) as $desc
    | (($f.comment.comments // $f.comments // []) | if $comment_limit > 0 then .[-$comment_limit:] else [] end) as $recent_comments

    | [
        "# \($issue_key // .key // "TICKET"): \($summary)",
        "- **Type:** \($itype) | **Status:** \($status) | **Priority:** \($prio) | **Updated:** \($updated)",
        (if $labels != "" then "- **Labels:** \($labels)" else empty end),
        "",
        "## Description & Acceptance Criteria",
        (if $desc != "" then $desc else "_No description provided._" end),
        (
          if ($stage == "implementation" or $stage == "pr-review") and ($recent_comments | length) > 0 then
            "",
            "## Recent Comments (Last \($recent_comments | length))",
            (
              $recent_comments[]
              | "- **\(.author.displayName // "Unknown")** (\(.updated // .created // "")): "
                + ((.body | clean_text) | if length > 800 then .[0:800] + "...[truncated]" else . end)
            )
          else empty end
        )
      ]
    | join("\n")
  ' "$raw_cache")

  if [[ -n "$out_path" ]]; then
    mkdir -p "${out_path:h}"
    print -r -- "$rendered" > "$out_path"
  fi

  print -r -- "$rendered"
}

main "$@"
