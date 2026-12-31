# Pages 0.1.4 on Umbrel

## Install or update

Use the Umbrel App Store entry for the same installation. Select **Update** to keep your sites, settings, backups and Onion keys. Keep a protected backup of the full app data directory. Uninstalling Pages can remove these data.

After updating, open **Sharing** for a published site. Its previous independent address should reappear once Tor is ready. If **Restore services after startup** is switched off, select **Enable** to resume service with the existing key. **Regenerate** changes the address permanently.

The app uses the Umbrel app proxy, a web container and the existing Tor sidecar. The dashboard still listens on the internal web port. The shared Umbrel Onion address and local links keep their existing paths.

## Package maintainers

Use the web image and multi-platform digest from the [Pages release](https://github.com/dennysubke/pages/releases/tag/v0.1.4). The compatible Tor sidecar remains `dennysubke/pages-tor:0.1.2`. Keep both images pinned to their multi-platform digests.

Keep the existing volume mounts, including `/site-socket` in both containers. Tor mounts this directory read-only. The web service needs write access. Both processes run with UID and GID 1000. Keep `TOR_SITE_SOCKET_DIR=/site-socket` and remove the obsolete `TOR_ONION_TARGET` variable.

To run the Linux checks from this repository, use Node.js 22.16 or later and Docker.

```bash
npm run check
npm test
docker build -t pages:test .
bash test/upgrade.sh pages:test
```

The upgrade check uses disposable volumes and an offline Tor container. It creates two websites in 0.1.2, reproduces the custom error page bug in 0.1.3, then verifies GET and HEAD on both site sockets after the update and after restarting both services. The same Onion addresses and site content must survive each step.

## Verify the installation

All three containers should be running:

```bash
sudo docker ps --filter name=denny-pages
```

Expected names include:

```text
denny-pages_app_proxy_1
denny-pages_web_1
denny-pages_tor_1
```

Inspect startup logs when necessary:

```bash
sudo docker logs --tail=100 denny-pages_web_1
sudo docker logs --tail=100 denny-pages_tor_1
```

## Use an independent Onion address

1. Create or open a website.
2. Open its **Sharing** tab.
3. Find **Independent Onion**.
4. Select **Generate Onion address**.
5. Wait until the status changes to **Ready**.
6. Open, copy, or display the QR code for the new root URL.

Example:

```text
http://<website-specific-onion-v3-address>.onion/
```

This address does not contain `/p/<slug>/` and is independent of Umbrel's own Pages Onion address.

The controls behave as follows:

- **Disable** stops the service but preserves the address and private key.
- **Enable** restores the same address.
- **Regenerate** retires the current identity and creates a new address. The old URL will no longer work.
- Deleting the website also removes its active Onion service and stored identity key.

The dedicated Tor sidecar means independent addresses do not require Umbrel Remote Tor to be enabled. The sidecar still requires normal outbound internet access so it can connect to the Tor network.

## Shared Umbrel Onion address

When Umbrel provides `APP_HIDDEN_SERVICE`, Pages also displays the original shared app Onion address:

```text
http://<pages-umbrel-address>.onion/p/my-website/
```

This remains separate from the new website-specific address. Both publishing methods may be used at the same time.

## Persistent Onion identity

The private identity key for each site is stored under the Pages application data directory:

```text
${APP_DATA_DIR}/data/tor/keys/<site-id>.key
```

Tor runtime state is stored under:

```text
${APP_DATA_DIR}/tor/state
```

The identity key keeps the Onion address stable across container restarts, Umbrel restarts, and image updates. Protect backups of the complete app-data directory. A normal website ZIP export does not include the Onion key.

## Custom domain

Configure a reverse proxy with:

```text
Forward host: umbrel.local
Forward port: 8377
Protocol: http
```

Preserve the incoming `Host` header, then add the hostname in the website's **Sharing** tab.

## Troubleshooting

### Independent Onion remains on Waiting

Check the Tor sidecar:

```bash
sudo docker ps --filter name=denny-pages_tor_1
sudo docker logs --tail=200 denny-pages_tor_1
```

Check that the control socket and authentication cookie exist:

```bash
sudo docker exec denny-pages_tor_1 sh -lc 'ls -la /run/tor-control'
```

Check the status seen by Pages:

```bash
sudo docker exec denny-pages_web_1 node -e \
  "fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(console.log)"
```

Tor may need a few minutes to bootstrap after the first installation. The Pages reconciliation loop retries automatically.

### First-start permission error

Do not add `user: "1000:1000"` to either service. Each container briefly initializes its bind mounts and then drops permanently to UID/GID `1000:1000`.

If an older installation has incompatible ownership, check the exact host path for the web data mount before repairing it.

```bash
DATA_PATH="$(sudo docker inspect denny-pages_web_1 --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')"
printf 'Pages data path: %s\n' "$DATA_PATH"
sudo chown -R 1000:1000 "$DATA_PATH"
sudo docker restart denny-pages_web_1 denny-pages_tor_1 denny-pages_app_proxy_1
```
