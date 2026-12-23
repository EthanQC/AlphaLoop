#!/usr/bin/env bash
# tools/sync-engine.sh: put a new snapshot of the upstream engine on the vendor branch.
#
# Usage:
#   tools/sync-engine.sh [--dry-run] [--allow-non-descendant] <upstream-commit-sha>
#   tools/sync-engine.sh --help
#
# What it does:
#   1. Refuses to run unless the working tree is clean and the local branch engine-upstream exists.
#      That branch is not created by a fresh clone; when it is missing the script prints the command
#      that recreates it.
#   2. Clones upstream into a temporary directory and resolves <sha> there. Upstream is never added
#      as a remote of this repository and none of its history is imported. <sha> must be on
#      upstream's default branch and must descend from the previous snapshot (ENGINE_VERSION on
#      engine-upstream); --allow-non-descendant lifts the second condition, for a deliberate step
#      back or after upstream rewrote its history.
#   3. In a temporary worktree of the branch engine-upstream, replaces the whole tree by the
#      snapshot (git archive) and checks that what was unpacked is exactly the tree of <sha>
#      (git archive would silently leave out export-ignore paths). Then applies the vendor layout:
#        removed  .github/ .claude/ README.en.md README.ja.md CONTRIBUTING.md SECURITY.md CLAUDE.md
#        moved    AGENTS.md and README.md into docs/upstream/
#        written  ENGINE_VERSION (upstream URL, full commit sha, commit date)
#      LICENSE and NOTICE are kept as they are; the script stops if either is missing.
#   4. Prints the hand-porting checklist: what changed since the previous snapshot under industry/,
#      site/, modules/, database/migrations/, docs/ and in .env.example, docker-compose.yml, Dockerfile.
#   5. Commits "engine: AIHOT @<short sha>" on engine-upstream, then stops.
#      With --dry-run it stops before the commit and the branch is left as it was.
#
# What it never does: merge, push, or touch the current branch and working tree.
# After it finishes, run the engine regression, then `git merge engine-upstream` on reborn
# (docs/alphaloop/engine-sync.md has the full procedure).
#
# Environment:
#   ENGINE_UPSTREAM_MIRROR  fetch the snapshot from this URL or path instead of the upstream URL
#                           (ENGINE_VERSION always records the upstream URL)
#   ENGINE_SYNC_TRAILER     optional last line of the commit message, e.g. a Co-Authored-By trailer.
#                           An agent that runs this script sets it to its own trailer; without it
#                           the commit carries no trailer.

set -euo pipefail

VENDOR_BRANCH="engine-upstream"
UPSTREAM_URL="https://github.com/KKKKhazix/AIHOT"
REMOVED_PATHS=(.github .claude README.en.md README.ja.md CONTRIBUTING.md SECURITY.md CLAUDE.md)
MOVED_TO_DOCS_UPSTREAM=(AGENTS.md README.md)
CHECKLIST_PATHS=(industry site modules database/migrations docs .env.example docker-compose.yml Dockerfile)

die() { echo "sync-engine: $*" >&2; exit 1; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

dry_run=0
allow_non_descendant=0
sha=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --dry-run) dry_run=1 ;;
    --allow-non-descendant) allow_non_descendant=1 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *)
      [ -z "$sha" ] || die "expected exactly one commit sha (see --help)"
      sha="$1"
      ;;
  esac
  shift
done
if [ -z "$sha" ]; then
  usage >&2
  exit 2
fi
[[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || die "not a commit sha (7 to 40 lowercase hex digits): $sha"

repo="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
cd "$repo"

[ -z "$(git status --porcelain)" ] || die "the working tree is not clean; commit or stash your changes first"
if ! git show-ref --verify --quiet "refs/heads/$VENDOR_BRANCH"; then
  # A fresh clone has no local vendor branch. Name the commit to recreate it from: a remote-tracking
  # branch when there is one, otherwise the snapshot most recently merged into HEAD, which is the
  # second parent of the newest merge whose second parent is a snapshot commit.
  restore_from="$(git for-each-ref --count=1 --format='%(refname:short)' "refs/remotes/*/$VENDOR_BRANCH")"
  if [ -z "$restore_from" ]; then
    while read -r merge; do
      second="$(git rev-parse --verify --quiet "$merge^2")" || continue
      case "$(git show -s --format=%s "$second")" in
        "engine: AIHOT @"*)
          restore_from="$second"
          break
          ;;
      esac
    done < <(git rev-list --merges --first-parent HEAD)
  fi
  {
    echo "sync-engine: the local branch $VENDOR_BRANCH does not exist (a fresh clone does not create it)."
    if [ -n "$restore_from" ]; then
      echo "Recreate it, then run this script again:"
      echo "  git branch $VENDOR_BRANCH $restore_from    # $(git show -s --format=%s "$restore_from")"
    else
      echo "No remote-tracking branch of that name and no merged snapshot in the history of HEAD:"
      echo "run this from the branch that carries the engine (reborn)."
    fi
  } >&2
  exit 1
fi
worktrees="$(git worktree list --porcelain)"
if grep -qx "branch refs/heads/$VENDOR_BRANCH" <<< "$worktrees"; then
  die "branch $VENDOR_BRANCH is checked out in a worktree; switch away from it first"
fi

source_url="${ENGINE_UPSTREAM_MIRROR:-$UPSTREAM_URL}"
previous_commit="$(git rev-parse --short "$VENDOR_BRANCH")"
previous_sha="$(git show "$VENDOR_BRANCH:ENGINE_VERSION" 2> /dev/null | sed -n 2p || true)"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/alphaloop-sync-engine.XXXXXX")"
worktree="$tmp/engine"
cleanup() {
  if [ -d "$worktree" ]; then
    git -C "$repo" worktree remove --force "$worktree" > /dev/null 2>&1 || true
  fi
  rm -rf -- "${tmp:?}"
  git -C "$repo" worktree prune
}
trap cleanup EXIT

echo "sync-engine: cloning $source_url into a temporary directory"
git clone --quiet --no-checkout --no-tags "$source_url" "$tmp/upstream"
full="$(git -C "$tmp/upstream" rev-parse --verify --quiet "${sha}^{commit}")" \
  || die "commit $sha was not found (or is ambiguous) in $source_url"
short="${full:0:7}"
commit_date="$(git -C "$tmp/upstream" show -s --format=%cI "$full")"

# The clone holds every upstream branch; only the default one is a source of snapshots.
git -C "$tmp/upstream" merge-base --is-ancestor "$full" HEAD \
  || die "commit $short is not on the default branch of $source_url. To take a snapshot from another branch, point ENGINE_UPSTREAM_MIRROR at a clone that has that branch checked out"
if [ -n "$previous_sha" ] && [ "$allow_non_descendant" -eq 0 ]; then
  git -C "$tmp/upstream" cat-file -e "${previous_sha}^{commit}" 2> /dev/null \
    || die "the previous snapshot $previous_sha is not in $source_url (rewritten history, or an incomplete mirror). Check by hand, then pass --allow-non-descendant"
  git -C "$tmp/upstream" merge-base --is-ancestor "$previous_sha" "$full" \
    || die "commit $short does not descend from the previous snapshot ${previous_sha:0:7}: this sync would move the engine backwards or sideways. Pass --allow-non-descendant if that is intended"
fi

git worktree add --quiet "$worktree" "$VENDOR_BRANCH"
git -C "$worktree" rm -r --quiet --ignore-unmatch -- .
[ -z "$(find "$worktree" -mindepth 1 -maxdepth 1 ! -name .git -print -quit)" ] \
  || die "the temporary worktree is not empty after removing the old snapshot"
git -C "$tmp/upstream" archive --format=tar "$full" | tar -x -C "$worktree"

# git archive leaves out export-ignore paths and rewrites export-subst files, tar cannot carry a
# submodule, and a line-ending or clean-filter rule changes a file as it is staged. Stage what was
# unpacked and require it to be upstream's tree, bit for bit, before the layout below touches it.
# --force: the snapshot is what upstream tracks, even where its own .gitignore matches.
git -C "$worktree" -c core.autocrlf=false add --all --force -- .
if [ "$(git -C "$worktree" write-tree)" != "$(git -C "$tmp/upstream" rev-parse "$full^{tree}")" ]; then
  echo "sync-engine: the unpacked snapshot differs from the tree of upstream commit $short (< upstream, > unpacked):" >&2
  diff <(git -C "$tmp/upstream" ls-tree -r --format='%(objectmode) %(objectname) %(path)' "$full") \
    <(git -C "$worktree" ls-files --format='%(objectmode) %(objectname) %(path)') | grep '^[<>]' | head -n 20 >&2 || true
  die "refusing to commit an incomplete or altered snapshot; look at upstream's .gitattributes and import this one by hand"
fi

# The vendor layout below assumes these exist and that upstream has no files where ours go.
for required in LICENSE NOTICE "${MOVED_TO_DOCS_UPSTREAM[@]}"; do
  [ -f "$worktree/$required" ] || die "the snapshot has no $required; decide the vendor layout by hand"
done
for ours in docs/upstream ENGINE_VERSION; do
  [ ! -e "$worktree/$ours" ] || die "upstream now ships its own $ours; decide the vendor layout by hand"
done

# A test or script that reads one of the files removed or moved below needs a decision by a person
# (keep the file in place on the vendor branch and override it on reborn instead).
layout_pattern="AGENTS\.md|CLAUDE\.md|CONTRIBUTING\.md|SECURITY\.md|README\.(en|ja)\.md|[\"'\`]README\.md[\"'\`]|\.github/|\.claude/"
layout_references="$(
  cd "$worktree"
  grep -rnE "$layout_pattern" tests scripts packages apps 2> /dev/null | cut -c1-200 | head -n 20
)" || true

for path in "${REMOVED_PATHS[@]}"; do
  rm -rf -- "${worktree:?}/$path"
done
mkdir -p "$worktree/docs/upstream"
for path in "${MOVED_TO_DOCS_UPSTREAM[@]}"; do
  mv -- "$worktree/$path" "$worktree/docs/upstream/$path"
done
printf '%s\n' "$UPSTREAM_URL" "$full" "$commit_date" > "$worktree/ENGINE_VERSION"

git -C "$worktree" -c core.autocrlf=false add --all --force -- .
if git -C "$worktree" diff --cached --quiet; then
  echo "sync-engine: $VENDOR_BRANCH ($previous_commit) already holds AIHOT @$short; nothing to do"
  exit 0
fi

echo
echo "AIHOT ${previous_sha:0:7} -> $short ($commit_date)"
git -C "$worktree" diff --cached --shortstat
echo
echo "Hand-porting checklist (A added, M modified, D deleted, R renamed since the previous snapshot):"
checklist="$(git -C "$worktree" diff --cached --name-status --find-renames -- "${CHECKLIST_PATHS[@]}")"
if [ -n "$checklist" ]; then
  printf '%s\n' "$checklist" | sed 's/^/  /'
else
  echo "  (nothing changed under the checklist paths)"
fi
if [ -n "$layout_references" ]; then
  echo
  echo "WARNING: engine code mentions a file that the vendor layout removes or moves. Review before merging:"
  printf '%s\n' "$layout_references" | sed 's/^/  /'
fi

if [ "$dry_run" -eq 1 ]; then
  echo
  echo "sync-engine: dry run, nothing committed; $VENDOR_BRANCH is still at $previous_commit"
  exit 0
fi

message="$tmp/commit-message"
{
  printf 'engine: AIHOT @%s\n\n' "$short"
  printf 'Snapshot of %s at\n%s (commit date %s),\n' "$UPSTREAM_URL" "$full" "$commit_date"
  printf 'imported as a single tree without upstream history.\n'
  if [ -n "$previous_sha" ]; then
    printf 'Previous snapshot: %s.\n' "$previous_sha"
  fi
  printf '\nVendor layout applied by tools/sync-engine.sh:\n'
  printf 'removed %s;\n' "${REMOVED_PATHS[*]}"
  printf 'moved %s to docs/upstream/; wrote ENGINE_VERSION.\n' "${MOVED_TO_DOCS_UPSTREAM[*]}"
  if [ -n "${ENGINE_SYNC_TRAILER:-}" ]; then
    printf '\n%s\n' "$ENGINE_SYNC_TRAILER"
  fi
} > "$message"
git -C "$worktree" commit --quiet -F "$message"

cat << EOF

sync-engine: $VENDOR_BRANCH is now at $(git rev-parse --short "$VENDOR_BRANCH") (AIHOT @$short).
Nothing was merged and nothing was pushed.

Next, by hand:
  1. Engine regression on the untouched upstream tree, in a temporary worktree:
       git worktree add <dir> $VENDOR_BRANCH
       cd <dir> && . <this repository>/tools/env.sh && npm ci && npm run typecheck \\
         && npm run build -w @aihot/web && npm run test:standalone
       DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<name>_test npm test
         (needs a PostgreSQL 17 server, and pg_dump and pg_restore 17 on PATH)
       git worktree remove <dir>
  2. Go through the checklist above: port what changed under industry/, site/ and modules/,
     read new migrations before they run, compare .env.example and docker-compose.yml.
  3. git switch reborn && git merge $VENDOR_BRANCH
     On a package-lock.json conflict take the upstream file, then: npm install --package-lock-only
  4. tools/check.sh
Details: docs/alphaloop/engine-sync.md
EOF
