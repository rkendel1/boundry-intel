# Runbook: Boundry knowledge at https://knowledge.boundry.company (Hetzner)

**Outcome:** models and agents read Boundry knowledge at `https://knowledge.boundry.company/mcp` (and AppPort at
`/appport`), served by the existing `boundry-intel` container on the Hetzner host, kept current hourly from repository
mirrors. Nothing else on the host changes: same container name, volume and loopback port; event ingestion keeps working
for existing publishers.

Prepared 2026-12-28 from `main` at the commit that added this file. The host and the private list of repositories are in
the private knowledge repository (`deploy/hetzner-knowledge.md`), not here.

## What was observed before writing this (2026-12-28, from outside the host)

| Fact | Evidence |
|---|---|
| `knowledge.boundry.company` **already resolves** to the host | wildcard `*.boundry.company` (DNS only) answers for any name; `knowledge` has no record of its own |
| Caddy on the host has **no certificate** for `knowledge.boundry.company` | HTTPS gets a TLS `internal error` alert; HTTP answers `308` (redirect) |
| `intel.trythissoftware.com` (the existing Boundry Intel site) **fails TLS the same way** | same alert; `portal.boundry.company` on the same host answers HTTPS 200, so the test path itself works |
| The running container, its image and its data | **not observed**: no SSH from the session that prepared this |

**Rehearsed end to end with real Docker (2026-12-28, in a sandbox, not on the host):** the pre-knowledge image (contract
version 1) running with an event in its store; `deploy-knowledge.sh` built, backed up (verified, 1 event restorable),
replaced the container, and the store evolved to version 4; `sync-knowledge.sh` cloned two mirrors and ingested them
(72 and 1,101 files), and a second run answered `unchanged` for both; through the committed Caddy block, `/mcp` listed
the four `intel_knowledge_*` tools, coverage showed both repositories `current-with-mirror` with `missing: []`, a
context question answered, `/v1/events` answered 404, and requests without a token 401; events from before the upgrade
were intact and new events were accepted; the previous image, started again on the evolved store, was ready and
accepted events. Only the image build differed: the sandbox needed its proxy's CA added.

So DNS needs no change for this to work, but see step 1: relying on the wildcard is fragile. The existing site's TLS
failure is a separate problem this runbook does not fix (step 0 records it).

## Who and what

Root over SSH on the host, a checkout of `main`, and about 30 minutes. Downtime: the backup's stop/archive/start window
(seconds) plus one container restart. Publishers get a brief 502 and resend safely (identity is `(product.id, id)`).

**Stop** at any failed check marked **STOP**; the rollback is at the end.

---

## 0. Record the starting state (read-only)

```bash
docker ps --filter name=boundry-intel --format '{{.Image}} {{.Status}} {{.Ports}}'
docker inspect -f '{{range .Mounts}}{{.Name}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' boundry-intel
curl -s http://127.0.0.1:21010/ready
grep -oE '^[A-Z_]+=' /opt/boundry-intel/env
grep -nE 'intel\.trythissoftware\.com|knowledge\.boundry\.company|21010' /etc/caddy/Caddyfile
```

Expect: the container up on `127.0.0.1:21010->8080`, the volume `boundry_intel_data` on `/data`, `/ready` answering
`"ready"`, and the env file naming (not showing) `FELTDB_MODE`, `FELTDB_PATH`, `BOUNDRY_INTEL_STORAGE`,
`BOUNDRY_INTEL_OPERATOR_TOKEN`. **STOP** if the container is not there or not ready: this runbook upgrades a running
service; a first installation follows `docs/deployment.md` §10 first. Write down what Caddy has for
`intel.trythissoftware.com` (the existing TLS failure).

## 1. DNS and the AppBoundry name (Cloudflare; owner)

`knowledge.boundry.company` resolves today only through the wildcard `*.boundry.company`, which belongs to AppBoundry's
application routing: the portal could assign the name `knowledge` to an application. Make it explicit:

* Cloudflare, zone `boundry.company`: add `A knowledge <host-ip>` (and `AAAA` if the host serves IPv6), **DNS only (grey
  cloud)**. Caddy obtains the certificate itself over HTTP-01/TLS-ALPN-01; a proxied (orange) record breaks issuance,
  exactly as for the other `boundry.company` hosts (appboundry `deploy/routing/README.md`). An explicit record takes
  precedence over the wildcard.
* AppBoundry portal environment: add `knowledge` to `APPBOUNDRY_ROUTING_RESERVED` (comma-separated, keep what is
  there), restart the portal. The portal then never assigns, signs or probes that name for an application.

Steps 2 to 8 do not depend on the explicit record (the wildcard already resolves); step 9 checks the certificate.

## 2. Repository mirrors (host)

Mirrors are bare clones under `/opt/boundry-intel/mirrors`, mounted read-only into the container at `/mirrors`. Public
repositories clone over HTTPS. **Each private repository** needs its own read-only GitHub deploy key (GitHub: repository
→ Settings → Deploy keys → Add, *without* write access):

```bash
install -d -m 700 /opt/boundry-intel/keys
ssh-keygen -t ed25519 -N '' -C "boundry-knowledge feltkit" -f /opt/boundry-intel/keys/feltkit   # one per private repository
cat /opt/boundry-intel/keys/feltkit.pub                                                          # paste into that repository's deploy keys
```

and an SSH host alias per repository, so each URL selects its key (`/root/.ssh/config`):

```
Host github-feltkit
  HostName github.com
  User git
  IdentityFile /opt/boundry-intel/keys/feltkit
  IdentitiesOnly yes
```

Its URL in the sources file is then `git@github-feltkit:rkendel1/feltkit.git`. Run `ssh -T git@github-feltkit` once to
accept GitHub's host key (it answers "successfully authenticated… does not provide shell access").

## 3. The sources file (host)

`/opt/boundry-intel/knowledge-sources.json` lists every repository (format: `deploy/hetzner/knowledge-sources.example.json`;
the real list is in the private deploy notes). `dir` is the container path (`/mirrors/<name>.git`); `url` is used by the
sync script to create a missing mirror.

```bash
install -m 644 knowledge-sources.json /opt/boundry-intel/knowledge-sources.json
```

## 4. A reader token for agents (host; never printed)

Models and agents must not use the operator token. If `grep -c '^BOUNDRY_INTEL_READER_TOKEN=' /opt/boundry-intel/env` is
`0`:

```bash
printf 'BOUNDRY_INTEL_READER_TOKEN=%s\n' "$(openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48)" >> /opt/boundry-intel/env
chmod 600 /opt/boundry-intel/env
```

## 5. Deploy (host)

From your machine, with the host in `HETZNER_HOST` or as `HOST=root@<host-ip>` in `deploy/hetzner/deploy.env`
(git-ignored):

```bash
npm run deploy:hetzner -- --check   # read-only: what the host has
npm run deploy:hetzner              # ships the committed HEAD and runs the host script below (without knowledge
                                    # while the host has no sources file)
```

The same by hand:

From a checkout of `main` on your machine:

```bash
tar czf - package.json package-lock.json Dockerfile .dockerignore src schema scripts deploy | ssh root@<host> 'rm -rf /opt/boundry-intel/src-build && mkdir -p /opt/boundry-intel/src-build && tar xzf - -C /opt/boundry-intel/src-build'
```

On the host:

```bash
cd /opt/boundry-intel/src-build && sh deploy/hetzner/deploy-knowledge.sh
```

It builds `boundry-intel:next` beside the running image, takes a **verified backup with the current image** (the store
evolves to contract version 4 on the new image's first start, which is not reversible in place), keeps the current image
as `boundry-intel:previous`, replaces the container (same name, volume and port; adds the read-only `/mirrors` and
sources mounts and `BOUNDRY_INTEL_KNOWLEDGE_SOURCES`), and waits for `/ready`. If `/ready` never comes it puts the
previous image back by itself and exits 1. **STOP** on exit 1: read the log it printed.

## 6. Sync, and the hourly timer (host)

```bash
install -d /opt/boundry-intel/bin
install -m 755 deploy/hetzner/sync-knowledge.sh /opt/boundry-intel/bin/sync-knowledge.sh
/opt/boundry-intel/bin/sync-knowledge.sh
```

The first run clones every mirror and ingests each repository (seconds to a minute per repository). Expect one JSON line
per repository with `"status": "ingested"`, and exit 0. A repository that cannot be cloned or fetched is reported and the
others continue (exit 1): fix its key or URL and run it again. Then schedule it:

```bash
install -m 644 deploy/hetzner/boundry-knowledge-sync.service deploy/hetzner/boundry-knowledge-sync.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now boundry-knowledge-sync.timer
systemctl list-timers boundry-knowledge-sync.timer
```

Optional, release evidence (which published versions ship what): for each published package,

```bash
docker exec boundry-intel node scripts/knowledge.mjs --service-store artifact --package create-feltkit@<version> --repository rkendel1/feltkit --package-dir packages/create
```

## 7. Caddy site (host)

Append `deploy/hetzner/Caddyfile.knowledge` to `/etc/caddy/Caddyfile`, then:

```bash
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
journalctl -u caddy --since '5 min ago' | grep -iE 'knowledge\.boundry\.company|certificate|error' | tail
```

The block serves only the read surface (`/health`, `/ready`, `/.well-known/appport`, `/appport`, `/appport/*`, `/mcp`);
everything else on this name, including event ingestion and the operator routes, answers 404. Verified with Caddy
2.10.2: the block validates, the six routes are proxied, `/v1/events`, `/v1/publishers` and `/` answer 404. Expect Caddy
to log a certificate obtained for `knowledge.boundry.company`. **STOP** if it logs an ACME failure: check that ports 80
and 443 reach the host and that the DNS record is not proxied.

## 8. Verify from outside (any machine)

```bash
curl -s https://knowledge.boundry.company/health
curl -s https://knowledge.boundry.company/ready
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://knowledge.boundry.company/v1/events
```

Expect `{"status":"alive",…}`, `"status":"ready"`, and `404`. Then the MCP surface, on the host, with the reader token
read from the env file into a header file (never on a command line):

```bash
umask 077; H=$(mktemp); printf 'Authorization: Bearer %s\nBoundry-Operator: %s\n' "$(grep '^BOUNDRY_INTEL_READER_TOKEN=' /opt/boundry-intel/env | cut -d= -f2-)" "$(whoami)@runbook" > "$H"
curl -s https://knowledge.boundry.company/mcp -H @"$H" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | grep -o '"name":"intel_knowledge_[a-z_]*"'
curl -s https://knowledge.boundry.company/mcp -H @"$H" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"intel_knowledge_coverage","arguments":{}}}' | head -c 1500; echo
rm -f "$H"
```

Expect the four tools `intel_knowledge_context`, `intel_knowledge_snapshots`, `intel_knowledge_source`,
`intel_knowledge_coverage`; and a coverage answer listing every repository from the sources file with a current snapshot,
`"missing": []`, and `freshness` `current-with-mirror`. **STOP** if a repository is missing or `no-snapshot`: run step 6
again and read its output.

## 9. Record the result

Record in the private backlog (BI-02): the image digests (`docker inspect -f '{{.Id}}' boundry-intel`), the backup
archive name, the coverage summary, and the outputs of step 8. Then add a probe for the new site to the Observatory
(`rkendel1/stack-intel`, `config/deployments.json`: `https://knowledge.boundry.company` with `/health` and `/ready`), so
its availability is observed daily rather than assumed.

## Connecting an agent

MCP endpoint `https://knowledge.boundry.company/mcp` (stateless Streamable HTTP), with headers
`Authorization: Bearer <reader token>` and `Boundry-Operator: <who is calling>`. Tools: `intel_knowledge_context`
(questions, with provenance and authority), `intel_knowledge_source` (follow-up reads), `intel_knowledge_snapshots`,
`intel_knowledge_coverage`. Hand out the reader token through the agent platform's secret store, never in a prompt.

## Rollback

* New image misbehaves after step 5: `docker rm -f boundry-intel` and start `boundry-intel:previous` with the §10 command
  of `docs/deployment.md` (volume and port only). The previous code runs against the evolved store (verified: contract
  version 1 code accepts events and registry writes on a version 4 store), so no restore is needed for that.
* The store itself must go back: restore the step 5 backup into a **new** volume and start the previous image on it
  (`docs/operator-guide.md` §7). Never restore over the live volume.
* Remove the site: delete the `knowledge.boundry.company` block, `caddy validate`, `systemctl reload caddy`.
* Stop syncing: `systemctl disable --now boundry-knowledge-sync.timer`. Mirrors and the store are left as they are.
