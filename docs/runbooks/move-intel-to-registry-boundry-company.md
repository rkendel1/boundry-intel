# Runbook: Boundry Intel at https://registry.boundry.company

**Outcome:** Boundry Intel answers at `https://registry.boundry.company`, the name its clients default to
(`scripts/intel.mjs`, stack-intel). Nothing about the service changes: same container, volume, loopback port
(`127.0.0.1:21010`), data and keys. Only the name in front of it changes.

`intel.boundry.company` is not this service's: it belongs to another Boundry service. Don't point it here.

**Why now (2026-12-28).** `intel.trythissoftware.com` fails TLS:
- `ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR` on `/health` and `/ready` in stack-intel's daily probe;
- the same alert in `deploy-knowledge-boundry-company.md`.

So nothing outside the host can reach Intel today. The other `boundry.company` sites on this host serve TLS.

## 1. DNS and the name (owner)

- Cloudflare, zone `boundry.company`: `A registry <host-ip>` (and `AAAA` if the host serves IPv6), **DNS only (grey
  cloud)**. Caddy issues the certificate itself; a proxied record breaks issuance. The wildcard `*.boundry.company`
  already resolves the name, but it belongs to AppBoundry's application routing; the explicit record takes precedence.
- AppBoundry portal: add `registry` to `APPBOUNDRY_ROUTING_RESERVED` (comma-separated, keep what is there) and restart the
  portal, so it never assigns, signs or probes `registry.boundry.company` for an application.

## 2. Caddy (host, root)

```bash
cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%F)
grep -nE 'intel\.|registry\.boundry' /etc/caddy/Caddyfile                       # record what is there
cat deploy/hetzner/Caddyfile.registry >> /etc/caddy/Caddyfile    # from a checkout of main
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

Leave the `intel.trythissoftware.com` block in place until step 4 passes; remove it afterwards, or keep it until every
client has moved (it serves nothing today).

## 3. Verify (from anywhere)

```bash
curl -s https://registry.boundry.company/health
curl -s https://registry.boundry.company/ready
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://registry.boundry.company/v1/registry     # 401 once registry ingestion is deployed, 404 before
```

**STOP** if TLS still fails: `journalctl -u caddy --since -10min | grep -i registry.boundry.company` shows why issuance failed.
The usual causes are an orange-cloud record, or port 80/443 closed.

## 4. Clients

- **stack-intel.** Its configuration defaults to the new name. A repository secret `INTEL_URL`, if set, overrides it:
  delete it (`gh secret delete INTEL_URL -R rkendel1/stack-intel`), or set it to `https://registry.boundry.company`.
- **Operators and agents.** `BOUNDRY_INTEL_URL` and MCP client configurations (`docs/operator-guide.md`).
- **Event publishers.** Products that post `boundry.event/1` envelopes to the old name move to the new one.

Rollback: restore `/etc/caddy/Caddyfile.bak-<date>` and reload. The service itself was not touched.
