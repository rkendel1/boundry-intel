#!/bin/sh
# Keep Boundry knowledge current: fetch every repository mirror, then ingest the new commits into the running service's
# store. Run as root on the host (the systemd timer boundry-knowledge-sync.timer does), or by hand.
#
#   sudo deploy/hetzner/sync-knowledge.sh
#
# 1. Reads the repository list from the container's own sources file (BOUNDRY_INTEL_KNOWLEDGE_SOURCES), so there is one
#    list, not two. Each entry's `dir` (/mirrors/<name>.git inside the container) maps to $MIRRORS on the host.
# 2. For each repository: a missing mirror is created with `git clone --mirror <url>`; an existing one is fetched
#    (`git fetch --prune`). A repository that fails to fetch is reported and skipped; the others continue.
# 3. Ingests in the container with `--service-store`, which opens exactly the store the service reads. Unchanged commits
#    write nothing; every attempt, including failures, is recorded and visible in `intel.knowledge.coverage`.
# Exits non-zero if any fetch or ingestion failed, so the timer's status shows it. Never deletes a mirror or the store.
set -u
CONTAINER=${CONTAINER:-boundry-intel}
MIRRORS=${MIRRORS:-/opt/boundry-intel/mirrors}
say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
failed=0

docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true || { say "container $CONTAINER is not running"; exit 1; }
mkdir -p "$MIRRORS"
rm -f "$MIRRORS/.sync-failures"

# One line per repository: "<dir> <url>" (url may be empty), read from the container's sources file.
list=$(docker exec "$CONTAINER" node -e '
  const { readFileSync } = require("node:fs");
  const file = process.env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES;
  if (!file) { console.error("BOUNDRY_INTEL_KNOWLEDGE_SOURCES is not set in the container"); process.exit(2); }
  for (const r of JSON.parse(readFileSync(file, "utf8")).repositories ?? []) console.log(`${r.dir} ${r.url ?? ""}`);
') || { say "cannot read the sources file from the container"; exit 1; }

echo "$list" | while read -r dir url; do
  [ -n "$dir" ] || continue
  # The loop runs in a subshell (a pipeline): failures are carried out through a marker file, not a variable.
  case "$dir" in /mirrors/*) ;; *) say "skip $dir: not under /mirrors"; echo fail >> "$MIRRORS/.sync-failures"; continue ;; esac
  host_dir="$MIRRORS/${dir#/mirrors/}"
  if [ -d "$host_dir" ]; then
    if git -C "$host_dir" fetch --prune --quiet; then say "fetched $host_dir"; else say "FETCH FAILED $host_dir"; echo fail >> "$MIRRORS/.sync-failures"; fi
  elif [ -n "$url" ]; then
    if git clone --mirror --quiet "$url" "$host_dir"; then say "cloned $url"; else say "CLONE FAILED $url"; echo fail >> "$MIRRORS/.sync-failures"; fi
  else
    say "MISSING $host_dir and no url to clone it from"; echo fail >> "$MIRRORS/.sync-failures"
  fi
done
[ -f "$MIRRORS/.sync-failures" ] && { failed=1; rm -f "$MIRRORS/.sync-failures"; }

# Ingest. Output is one JSON object per repository (status ingested | unchanged | failed).
if ! docker exec "$CONTAINER" node scripts/knowledge.mjs --service-store sync; then failed=1; fi

[ "$failed" = 0 ] && say "sync complete" || say "sync finished with failures (see above and intel.knowledge.coverage)"
exit "$failed"
