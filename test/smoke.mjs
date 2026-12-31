import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const temp = mkdtempSync(path.join(tmpdir(), 'pages-smoke-'));
const dataDir = path.join(temp, 'data');
const binDir = path.join(temp, 'bin');
mkdirSync(dataDir, { recursive: true });
mkdirSync(binDir, { recursive: true });

const torDir = path.join(temp, 'tor-control');
const torSocket = path.join(torDir, 'control');
const torCookie = path.join(torDir, 'control.authcookie');
const siteSocketDir = path.join(temp, 'site-socket');
const siteSocket = path.join(siteSocketDir, 'pages.sock');
mkdirSync(torDir, { recursive: true });
mkdirSync(siteSocketDir, { recursive: true });
const torCookieValue = Buffer.alloc(32, 7);
writeFileSync(torCookie, torCookieValue, { mode: 0o600 });

const activeOnions = new Map();
const targetFor = hostname => activeOnions.get(hostname.split('.')[0]);
let rejectRemoval = false;
const onionKeys = new Map();
let onionCounter = 0;
const fakeTor = createServer((socket) => {
  socket.on('error', () => {});
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    while (buffer.includes('\r\n')) {
      const index = buffer.indexOf('\r\n');
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (line.startsWith('AUTHCHALLENGE SAFECOOKIE ')) {
        const clientNonce = Buffer.from(line.slice('AUTHCHALLENGE SAFECOOKIE '.length), 'hex');
        const serverNonce = Buffer.alloc(32, 9);
        const payload = Buffer.concat([torCookieValue, clientNonce, serverNonce]);
        const serverHash = crypto.createHmac('sha256', 'Tor safe cookie authentication server-to-controller hash').update(payload).digest('hex').toUpperCase();
        socket.write(`250 AUTHCHALLENGE SERVERHASH=${serverHash} SERVERNONCE=${serverNonce.toString('hex').toUpperCase()}\r\n`);
      } else if (line.startsWith('AUTHENTICATE ')) {
        socket.write('250 OK\r\n');
      } else if (line === 'GETINFO onions/detached') {
        socket.write(`250+onions/detached=\r\n${[...activeOnions.keys()].join('\r\n')}${activeOnions.size ? '\r\n' : ''}.\r\n250 OK\r\n`);
      } else if (line === 'GETINFO status/bootstrap-phase network-liveness') {
        socket.write('250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100 TAG=done SUMMARY=Done\r\n250-network-liveness=up\r\n250 OK\r\n');
      } else if (line.startsWith('ADD_ONION ')) {
        const key = line.split(' ')[1];
        let serviceId = onionKeys.get(key);
        let privateKey = '';
        if (!serviceId) {
          onionCounter += 1;
          serviceId = `${String.fromCharCode(96 + onionCounter).repeat(55)}2`;
          privateKey = `ED25519-V3:${Buffer.alloc(64, onionCounter).toString('base64')}`;
          onionKeys.set(privateKey, serviceId);
        }
        const socketPath = line.match(/ Flags=Detach Port=80,unix:(\/[^ ]+)$/)?.[1];
        assert.ok(socketPath && path.dirname(socketPath) === siteSocketDir);
        assert.notEqual(socketPath, siteSocket);
        assert.ok(statSync(socketPath).isSocket());
        assert.equal(statSync(socketPath).mode & 0o777, 0o600);
        assert.ok(!activeOnions.has(serviceId), 'A service must be detached before it can be re-registered');
        activeOnions.set(serviceId, socketPath);
        socket.write(`250-ServiceID=${serviceId}\r\n${privateKey ? `250-PrivateKey=${privateKey}\r\n` : ''}250 OK\r\n`);
      } else if (line.startsWith('DEL_ONION ')) {
        if (rejectRemoval) {
          socket.write('551 Removal failed\r\n');
          continue;
        }
        activeOnions.delete(line.slice('DEL_ONION '.length));
        socket.write('250 OK\r\n');
      } else {
        socket.write('552 Unrecognized command\r\n');
      }
    }
  });
});
await new Promise((resolve, reject) => fakeTor.listen(torSocket, (error) => error ? reject(error) : resolve()));

const fakeQr = path.join(binDir, 'qrencode');
writeFileSync(fakeQr, `#!/bin/sh
cat <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>
SVG
`);
chmodSync(fakeQr, 0o755);

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

const port = await freePort();
const onionHost = `${'a'.repeat(56)}.onion`;
function startPages() {
  const child = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
      PORT: String(port),
      DATA_DIR: dataDir,
      PAGES_DISABLE_AUTH: 'true',
      PAGES_DEVICE_DOMAIN: 'umbrel.local',
      PAGES_PUBLIC_PORT: '8377',
      PAGES_HIDDEN_SERVICE: onionHost,
      TOR_CONTROL_SOCKET: torSocket,
      TOR_CONTROL_COOKIE: torCookie,
      TOR_ONION_TARGET: `unix:${siteSocket}`,
      TOR_SITE_SOCKET_DIR: siteSocketDir,
      TOR_RECONCILE_INTERVAL_MS: '10000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return child;
}
let output = '';
let child = startPages();

const base = `http://127.0.0.1:${port}`;

function getWithHost(hostname, pathname = '/') {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: pathname, headers: { Host: hostname } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
  });
}

function requestSite(socketPath, host, pathname = '/', method = 'GET') {
  return new Promise((resolve, reject) => {
    const headers = { Host: host, 'X-Forwarded-Host': host, Accept: 'text/html' };
    const request = http.request({ socketPath, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    request.on('error', reject);
    request.end();
  });
}

async function change(route, input, method = 'PATCH') {
  const res = await fetch(base + '/api/' + route, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input)
  });
  assert.ok(res.ok, await res.clone().text());
  return res.json();
}

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok && (await response.json()).managed_tor_state === 'ready') return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Pages did not start.\n${output}`);
}

try {
  await waitForServer();

  const health = await fetch(`${base}/api/health`).then((response) => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.version, '0.1.4');
  assert.equal(health.onion_available, true);
  assert.equal(health.managed_tor_available, true);
  assert.equal(health.managed_tor_state, 'ready');
  assert.equal(health.managed_tor_bootstrap, 100);
  assert.equal(existsSync(siteSocket), false);

  const system = await fetch(`${base}/api/system`).then((response) => response.json());
  assert.equal(system.version, '0.1.4');
  assert.equal(system.access.local_origin, 'http://umbrel.local:8377');
  assert.equal(system.access.onion_origin, `http://${onionHost}`);
  assert.equal(system.access.onion_available, true);
  assert.equal(system.managed_tor.state, 'ready');
  assert.equal(system.managed_tor.bootstrap_progress, 100);

  const templates = await fetch(`${base}/api/templates`).then((response) => response.json());
  assert.equal(templates.length, 9);
  assert.ok(templates.some((template) => template.id === 'portfolio'));
  assert.ok(templates.some((template) => template.id === 'nostr'));

  const preview = await fetch(`${base}/template-preview/portfolio/`);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /Alex Morgan/);

  const createdResponse = await fetch(`${base}/api/sites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Onion Demo', slug: 'onion-demo', template: 'portfolio', spa_fallback: true, cors: true })
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.slug, 'onion-demo');

  const website = await fetch(`${base}/p/onion-demo/`);
  assert.equal(website.status, 200);
  assert.match(await website.text(), /Onion Demo/i);

  const generatedResponse = await fetch(`${base}/api/sites/${created.id}/onion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'generate' })
  });
  assert.equal(generatedResponse.status, 200);
  const generated = await generatedResponse.json();
  assert.equal(generated.independent_onion.created, true);
  assert.equal(generated.independent_onion.enabled, true);
  assert.equal(generated.independent_onion.ready, true);
  assert.match(generated.independent_onion.hostname, /^[a-z2-7]{56}\.onion$/);

  const independentWebsite = await getWithHost(generated.independent_onion.hostname);
  assert.equal(independentWebsite.status, 200);
  assert.match(independentWebsite.body, /Onion Demo/i);

  const firstHost = generated.independent_onion.hostname;
  const firstPath = targetFor(firstHost);
  const second = await change('sites', { name: 'Second Site', slug: 'second', template: 'portfolio' }, 'POST');
  const secondSite = await change(`sites/${second.id}/onion`, { action: 'generate' }, 'POST');
  const secondHost = secondSite.independent_onion.hostname;
  const secondPath = targetFor(secondHost);
  assert.notEqual(firstPath, secondPath);
  assert.equal(activeOnions.size, 2);
  assert.equal((await fetch(base + '/api/system').then(res => res.json())).managed_tor.active_services, 2);
  assert.equal(existsSync(siteSocket), false);

  // The socket binding selects the error page even with another site's Host.
  const secondRoot = path.join(dataDir, 'sites', String(second.id));
  const errorBody = '<h1>Second Site not found</h1>';
  writeFileSync(path.join(secondRoot, '404.html'), errorBody);
  mkdirSync(path.join(secondRoot, 'empty'));
  for (const route of ['/missing', '/empty/']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await requestSite(secondPath, firstHost, route, method);
      assert.equal(response.status, 404);
      assert.equal(response.body, method === 'HEAD' ? '' : errorBody);
    }
  }
  assert.equal((await requestSite(secondPath, firstHost, '/admin')).body, 'Not found');

  for (const host of [firstHost, secondHost, onionHost, 'localhost', 'example.invalid']) {
    const siteA = await requestSite(firstPath, host);
    const siteB = await requestSite(secondPath, host);
    assert.equal(siteA.status, 200);
    assert.match(siteA.body, /Onion Demo/i);
    assert.doesNotMatch(siteA.body, /Second Site/i);
    assert.match(siteB.body, /Second Site/i);
    assert.doesNotMatch(siteB.body, /Onion Demo/i);
    for (const route of ['/admin', '/admin/app.js', '/api', '/api/health', '/api/auth/status',
      '/p', '/p/second/', '/p/onion-demo/', '/template-preview/docs/', '/%61pi%2fhealth', '/a/../admin']) {
      const response = await requestSite(firstPath, host, route);
      assert.equal(response.status, 404, route);
      assert.equal(response.body, 'Not found');
    }
    assert.equal((await requestSite(firstPath, host, '/api/auth/login', 'POST')).status, 404);
  }
  assert.equal((await requestSite(firstPath, secondHost, '/styles.css', 'HEAD')).status, 200);
  assert.equal((await requestSite(firstPath, secondHost, '/', 'OPTIONS')).status, 204);
  assert.equal((await requestSite(firstPath, secondHost, '/api/health', 'OPTIONS')).status, 404);
  assert.equal((await requestSite(firstPath, secondHost, '/article')).status, 200);
  assert.equal((await getWithHost(onionHost, '/p/second/')).status, 200);
  assert.equal((await getWithHost('localhost', '/admin')).status, 200);

  // The test dashboard bypasses authentication. A site socket must never
  // gain preview access, even if a draft's service is explicitly kept live.
  await change('settings', { onion_published_only: false });
  await change(`sites/${second.id}`, { published: false });
  assert.equal((await requestSite(secondPath, firstHost, '/?preview=1')).status, 404);
  assert.equal((await requestSite(secondPath, secondHost)).status, 404);
  await change(`sites/${second.id}`, { published: true });
  assert.equal((await requestSite(secondPath, secondHost)).status, 200);
  await change('settings', { onion_published_only: true });
  await change(`sites/${second.id}`, { published: false });
  assert.equal(existsSync(secondPath), false);
  await change(`sites/${second.id}`, { published: true });
  assert.match((await requestSite(targetFor(secondHost), firstHost)).body, /Second Site/i);

  // Simulate a web-only crash. Tor still has detached services, including
  // a pre-upgrade target, while the filesystem retains stale socket entries.
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  activeOnions.set(firstHost.split('.')[0], siteSocket);
  child = startPages();
  await waitForServer();
  for (let i = 0; i < 80; i++) {
    const status = await fetch(base + '/api/system').then(res => res.json());
    if (status.managed_tor.active_services === 2) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const restored = targetFor(firstHost);
  assert.notEqual(restored, siteSocket);
  assert.notEqual(restored, firstPath);
  assert.equal(existsSync(firstPath), false);
  assert.match((await requestSite(restored, secondHost)).body, /Onion Demo/i);
  assert.match((await requestSite(targetFor(secondHost), firstHost)).body, /Second Site/i);
  assert.equal(readdirSync(siteSocketDir).length, 2);
  const deletedPath = targetFor(secondHost);
  await change(`sites/${second.id}`, undefined, 'DELETE');
  assert.equal(existsSync(deletedPath), false);
  assert.equal(targetFor(secondHost), undefined);

  rejectRemoval = true;
  const disabled = await fetch(`${base}/api/sites/${created.id}/onion`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'disable' })
  }).then((response) => response.json());
  assert.equal(disabled.independent_onion.enabled, false);
  assert.equal(existsSync(restored), false);
  rejectRemoval = false;
  assert.equal(disabled.independent_onion.state, 'disabled');
  assert.equal((await getWithHost(generated.independent_onion.hostname)).status, 410);

  const enabled = await fetch(`${base}/api/sites/${created.id}/onion`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'enable' })
  }).then((response) => response.json());
  assert.equal(enabled.independent_onion.hostname, generated.independent_onion.hostname);
  assert.equal(enabled.independent_onion.ready, true);
  assert.equal((await getWithHost(generated.independent_onion.hostname)).status, 200);

  const previous = targetFor(firstHost);
  assert.notEqual(previous, restored);
  assert.match((await requestSite(previous, secondHost)).body, /Onion Demo/i);
  const regenerated = await fetch(`${base}/api/sites/${created.id}/onion`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'regenerate' })
  }).then((response) => response.json());
  assert.notEqual(regenerated.independent_onion.hostname, generated.independent_onion.hostname);
  assert.equal(regenerated.independent_onion.ready, true);
  assert.equal(existsSync(previous), false);
  const newHost = regenerated.independent_onion.hostname;
  const newPath = targetFor(newHost);
  assert.notEqual(newPath, previous);
  assert.match((await requestSite(newPath, firstHost)).body, /Onion Demo/i);
  await change('settings', { independent_onion_enabled: false });
  assert.equal(existsSync(newPath), false);
  assert.equal(activeOnions.size, 0);
  await change('settings', { independent_onion_enabled: true });
  assert.match((await requestSite(targetFor(newHost), firstHost)).body, /Onion Demo/i);
  assert.equal((await getWithHost(generated.independent_onion.hostname)).status, 410);
  assert.equal((await getWithHost(regenerated.independent_onion.hostname)).status, 200);

  const draftResponse = await fetch(`${base}/api/sites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Private Draft', slug: 'private-draft', template: 'docs', published: false })
  });
  assert.equal(draftResponse.status, 201);
  const draft = await draftResponse.json();
  assert.equal(draft.published, false);
  assert.equal((await fetch(`${base}/p/private-draft/`)).status, 404);
  assert.equal((await fetch(`${base}/p/private-draft/?preview=1`)).status, 200);

  const dashboard = await fetch(`${base}/api/dashboard`).then((response) => response.json());
  assert.equal(dashboard.totals.published, 1);
  assert.equal(dashboard.totals.drafts, 1);

  const qr = await fetch(`${base}/api/share/qr?url=${encodeURIComponent(`http://${onionHost}/p/onion-demo/`)}`);
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.match(await qr.text(), /<svg/);

  console.log('Pages smoke test passed.');
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await new Promise((resolve) => fakeTor.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
