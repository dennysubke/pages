#!/usr/bin/env bash
# Exercise the published 0.1.2 and 0.1.3 images against a real, offline Tor sidecar.
set -euo pipefail

old=dennysubke/pages:0.1.2@sha256:ef4c8d9f6fb1c4af68616f4e7cfdb2f32c195bb0e35bcd41e5c31b86c1cc48ee
previous=ghcr.io/dennysubke/pages:0.1.3@sha256:b2967081ea58d32efd5254005cf60d9c4795c017900a1823b7568a7b3c43ea73
tor=dennysubke/pages-tor:0.1.2@sha256:75d8ae51f56485c80b9ee611aec7311229f3958af9b253f676af3086b384fd38
prefix=pages-test-$(openssl rand -hex 6)
export PAGES_ADMIN_PASSWORD="$(openssl rand -hex 24)"
cleanup() {
  docker rm -f "$prefix-web" "$prefix-tor" >/dev/null 2>&1 || true
  docker volume rm "$prefix-data" "$prefix-sockets" "$prefix-control" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run -d --name "$prefix-tor" --network none \
  -v "$prefix-control:/run/tor-control" -v "$prefix-sockets:/site-socket:ro" \
  "$tor" tor -f /etc/tor/torrc --DisableNetwork 1 >/dev/null

start_pages() {
  docker run -d --name "$prefix-web" --network none -e PAGES_ADMIN_PASSWORD \
    -v "$prefix-control:/tor-control:ro" -v "$prefix-sockets:/site-socket" \
    -v "$prefix-data:/data" "$1" >/dev/null
}
verify() {
  docker exec -i -u 1000:1000 "$prefix-web" node --input-type=module - "$1" < test/upgrade.mjs
}
start_pages "$old"
verify seed
docker stop "$prefix-web" >/dev/null
docker rm "$prefix-web" >/dev/null
start_pages "$previous"
verify previous
docker stop "$prefix-web" >/dev/null
docker rm "$prefix-web" >/dev/null
start_pages "${1:-pages:test}"
verify upgrade
docker restart "$prefix-tor" >/dev/null
docker restart "$prefix-web" >/dev/null
verify restart
