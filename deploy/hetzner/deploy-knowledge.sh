#!/bin/sh
# Deploy Boundry Intel with Boundry knowledge on the host, replacing the running container. Run as root, from the
# uploaded build context (/opt/boundry-intel/src-build): see docs/runbooks/deploy-knowledge-boundry-company.md.
#
#   sudo deploy/hetzner/deploy-knowledge.sh
#
# KNOWLEDGE=auto (npm run deploy:hetzner) deploys without the knowledge mounts while there is no sources file.
#
# Order, and why:
#   1. build the new image beside the running one (boundry-intel:next); nothing changes yet;
#   2. take a verified backup with the CURRENT image (scripts/backup.sh): the store is evolved to contract version 4 on
#      the new image's first start, and that is not reversible in place;
#   3. keep the current image as boundry-intel:previous, then replace the container: same name, same volume, same
#      loopback port, plus the read-only knowledge mounts and BOUNDRY_INTEL_KNOWLEDGE_SOURCES;
#   4. wait for /ready (a real query against the evolved store); if it never comes, put the previous image back.
# The previous image still runs against the evolved store (verified: contract version 1 code accepts events and
# registry writes on a version 4 store), so step 4's rollback needs no restore. A restore is the fallback (runbook).
set -eu
CONTAINER=${CONTAINER:-boundry-intel}
VOLUME=${VOLUME:-boundry_intel_data}
BASE=${BASE:-/opt/boundry-intel}
PORT=${PORT:-21010}
READY_URL="http://127.0.0.1:$PORT/ready"
READY_ATTEMPTS=${READY_ATTEMPTS:-60}   # 2 s apart: two minutes by default
SOURCES="$BASE/knowledge-sources.json"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }

# REQUIRE_ROOT=0 exists for the tests (test/deploy.test.mjs), which run unprivileged with a stand-in docker.
[ "${REQUIRE_ROOT:-1}" = 0 ] || [ "$(id -u)" = 0 ] || { say "run as root"; exit 1; }
[ -f Dockerfile ] && [ -f scripts/backup.sh ] || { say "run from the uploaded build context ($BASE/src-build)"; exit 1; }
[ -f "$BASE/env" ] || { say "$BASE/env is missing (the service's environment file)"; exit 1; }
knowledge=yes
if [ ! -f "$SOURCES" ]; then
  [ "${KNOWLEDGE:-required}" = auto ] || { say "$SOURCES is missing: copy deploy/hetzner/knowledge-sources.example.json there and list the repositories"; exit 1; }
  knowledge=no
  say "no $SOURCES: deploying without Boundry knowledge"
fi
[ "$knowledge" = no ] || mkdir -p "$BASE/mirrors"
grep -q '^BOUNDRY_INTEL_READER_TOKEN=' "$BASE/env" || say "warning: no BOUNDRY_INTEL_READER_TOKEN in $BASE/env; agents would need the operator token (see the runbook)"

say "1/4 building boundry-intel:next"
docker build -q -t boundry-intel:next . >/dev/null

if docker inspect "$CONTAINER" >/dev/null 2>&1; then
  # The image ID, not the name it was started with: that name is boundry-intel:next, which the build above has moved.
  current=$(docker inspect -f '{{.Image}}' "$CONTAINER")
  say "2/4 verified backup with the current image ($current)"
  IMAGE="$current" CONTAINER="$CONTAINER" VOLUME="$VOLUME" READY_URL="$READY_URL" sh scripts/backup.sh "${BACKUP_DIR:-/var/backups/boundry-intel}" >/dev/null
  docker tag "$current" boundry-intel:previous
else
  say "2/4 no running $CONTAINER: nothing to back up (first deployment)"
fi

run() {
  image=$1
  set --
  [ "$knowledge" = no ] || set -- -e BOUNDRY_INTEL_KNOWLEDGE_SOURCES=/etc/boundry-intel/knowledge-sources.json \
    -v "$BASE/mirrors":/mirrors:ro \
    -v "$SOURCES":/etc/boundry-intel/knowledge-sources.json:ro
  # Apply requests go out; the host program's answers come back read-only.
  [ -d /var/lib/boundry-apply/requests ] && set -- "$@" -v /var/lib/boundry-apply/requests:/apply/requests -v /var/lib/boundry-apply/results:/apply/results:ro
  docker run -d --name "$CONTAINER" --restart unless-stopped --env-file "$BASE/env" -v "$VOLUME":/data "$@" \
    -p "127.0.0.1:$PORT:8080" "$image" >/dev/null
}
wait_ready() {
  i=0
  while [ $i -lt "$READY_ATTEMPTS" ]; do
    curl -fsS -m 5 "$READY_URL" 2>/dev/null | grep -q '"ready"' && return 0
    i=$((i + 1)); sleep 2
  done
  return 1
}

say "3/4 replacing $CONTAINER with boundry-intel:next"
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
run boundry-intel:next

say "4/4 waiting for $READY_URL"
if wait_ready; then
  docker tag boundry-intel:next boundry-intel:local
  say "ready: $(curl -fsS -m 5 "$READY_URL")"
  [ "$knowledge" = no ] || say "next: sync knowledge (deploy/hetzner/sync-knowledge.sh), add the Caddy site, verify (runbook steps 6-9)"
else
  say "NOT READY: rolling back to boundry-intel:previous"
  docker logs --tail 50 "$CONTAINER" >&2 || true
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if docker image inspect boundry-intel:previous >/dev/null 2>&1; then
    # With the knowledge mounts: the previous image may be a knowledge one, and an older image ignores them.
    run boundry-intel:previous
    wait_ready && say "rolled back; the previous image is serving" || say "ROLLBACK NOT READY: restore from the backup (runbook, Rollback)"
  fi
  exit 1
fi
