#!/bin/sh
# Deploy the committed HEAD of this repository to the Hetzner host, from your machine.
#
#   npm run deploy:hetzner              ship HEAD, then build, back up, replace and verify on the host
#   npm run deploy:hetzner -- --check   read-only: report what the host has
#
# The host comes from HETZNER_HOST, or from HOST= in deploy/hetzner/deploy.env (git-ignored: this repository is public).
# The host side is deploy-knowledge.sh (with knowledge once the host has a sources file), which rolls back to the previous image if the new one never becomes ready.
# First-time host setup (env file, sources file, mirrors, Caddy) is in docs/runbooks/deploy-knowledge-boundry-company.md.
set -eu
die() { echo "ERROR: $*" >&2; exit 1; }
cd "$(dirname "$0")/../.."

check=0
for a in "$@"; do
  case "$a" in
    --check) check=1 ;;
    *) die "unknown option '$a' (--check)" ;;
  esac
done

host=${HETZNER_HOST:-}
if [ -z "$host" ] && [ -f deploy/hetzner/deploy.env ]; then
  host=$(sed -n 's/^HOST=//p' deploy/hetzner/deploy.env | tail -n 1)
fi
[ -n "$host" ] || die "no host: set HETZNER_HOST, or HOST=root@<address> in deploy/hetzner/deploy.env"

if [ "$check" = 1 ]; then
  exec ssh -o ConnectTimeout=10 "$host" sh -s <<'REMOTE'
docker ps -a --filter name=boundry-intel --format 'container: {{.Names}} {{.Image}} {{.Status}} {{.Ports}}'
for f in /opt/boundry-intel/env /opt/boundry-intel/knowledge-sources.json /opt/boundry-intel/bin/sync-knowledge.sh; do
  [ -f "$f" ] && echo "present: $f" || echo "MISSING: $f"
done
echo "ready: $(curl -fsS -m 5 http://127.0.0.1:21010/ready || echo 'no answer')"
REMOTE
fi

commit=$(git rev-parse --short=12 HEAD)
[ -z "$(git status --porcelain)" ] || echo "NOTE: uncommitted changes are NOT deployed; only commit $commit is." >&2
echo "Deploying $commit to $host"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# An archive file rather than a pipe, so that a failing `git archive` stops the deploy.
git archive --format=tar.gz -o "$tmp/src.tgz" HEAD package.json package-lock.json Dockerfile .dockerignore src schema scripts deploy
ssh -o ConnectTimeout=10 "$host" 'rm -rf /opt/boundry-intel/src-build && mkdir -p /opt/boundry-intel/src-build && tar xzf - -C /opt/boundry-intel/src-build' < "$tmp/src.tgz"
# The hourly timer runs an installed copy of the sync script: keep it current where it has been installed.
ssh "$host" 'cd /opt/boundry-intel/src-build && KNOWLEDGE=auto sh deploy/hetzner/deploy-knowledge.sh && if [ -f /opt/boundry-intel/bin/sync-knowledge.sh ]; then install -m 755 deploy/hetzner/sync-knowledge.sh /opt/boundry-intel/bin/sync-knowledge.sh; fi'
