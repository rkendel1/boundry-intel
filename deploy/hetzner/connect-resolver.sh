#!/bin/sh
# Run once on the host: gives the registry its own Resolver key (read and write on prod, never reveal) and records it in
# the service's env file. Deploy afterwards. Asks for a Resolver admin key without showing or storing it.
set -eu
env_file=/opt/boundry-intel/env
if grep -q '^RESOLVER_API_KEY=' "$env_file"; then echo "already connected; nothing changed"; exit 0; fi
printf 'Resolver admin key (typing is hidden): '
stty -echo 2>/dev/null; read -r admin; stty echo 2>/dev/null; echo
key=$(RESOLVER_API_KEY="$admin" docker exec -e RESOLVER_API_KEY -e RESOLVER_URL=http://127.0.0.1:8080 resolver \
  node /usr/local/lib/node_modules/@appport/resolver/dist/cli.js keys create registry-settings --grant 'read,write:ref://prod/*')
[ -n "$key" ] || { echo "Resolver returned no key; nothing changed"; exit 1; }
printf 'RESOLVER_URL=https://resolver.boundry.company\nRESOLVER_API_KEY=%s\n' "$key" >> "$env_file"
echo "Connected. Deploy the registry to use it."
