// Runs inside the web container. All identities and credentials are disposable.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { get, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const mode = process.argv[2];
const origin = 'http://127.0.0.1:3000';
const fixture = '/data/test-identities.json';
const sockets = () => readdirSync('/site-socket', { withFileTypes: true })
  .filter(entry => entry.isSocket()).map(entry => '/site-socket/' + entry.name);
let cookie;
async function api(route, input) {
  const res = await fetch(origin + '/api/' + route, {
    method: input ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Cookie: cookie || '' },
    body: JSON.stringify(input)
  });
  assert.ok(res.ok, 'API request failed on ' + route + ' (' + res.status + ')');
  if (route === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
  return res.json();
}
async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error('Timed out waiting for Pages and Tor during ' + mode);
}
await waitFor(async () => {
  const health = await fetch(origin + '/api/health').then(res => res.json()).catch(() => null);
  return health?.managed_tor_available;
});
await api('auth/login', { password: process.env.PAGES_ADMIN_PASSWORD });
const names = ['North', 'South'];
if (mode === 'seed') {
  const saved = [];
  for (const name of names) {
    const site = await api('sites', { name, slug: name.toLowerCase(), template: 'portfolio' });
    const root = '/data/sites/' + site.id;
    mkdirSync(root + '/empty');
    writeFileSync(root + '/404.html', '<h1>' + name + ' – missing</h1>');
    const data = await api('sites/' + site.id + '/onion', { action: 'generate' });
    saved.push(data.independent_onion.hostname);
  }
  assert.equal(new Set(saved).size, 2);
  writeFileSync(fixture, JSON.stringify(saved), { mode: 0o600 });
} else {
  const saved = JSON.parse(readFileSync(fixture));
  await waitFor(async () => sockets().length === 2 &&
    (await api('dashboard')).sites.every(site => !site.independent_onion.last_error));
  const sites = (await api('dashboard')).sites;
  assert.equal(sites.length, 2);
  for (const site of sites) {
    assert.ok(site.independent_onion.hostname === saved[names.indexOf(site.name)]);
    assert.ok(site.published);
  }
  const found = new Set();
  for (const socketPath of sockets()) {
    assert.ok(socketPath !== '/site-socket/pages.sock');
    const read = host => new Promise((resolve, reject) => {
      get({ socketPath, path: '/', headers: { Host: host }, agent: false }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve(names.findIndex(name => body.includes(name))));
      }).on('error', reject);
    });
    let owner;
    await waitFor(async () => (owner = await read('localhost')) !== -1);
    for (const host of saved) assert.equal(await read(host), owner);
    // Tor binds each site to its own socket. A foreign Host must never
    // select another site's content, even on an error path.
    const expected = '<h1>' + names[owner] + ' – missing</h1>';
    for (const path of ['/missing', '/empty/']) {
      for (const method of ['GET', 'HEAD']) {
        const headers = { Host: saved[1 - owner], Accept: 'text/html' };
        const response = await new Promise((resolve, reject) => {
          request({ socketPath, path, method, headers, agent: false }, resolve).on('error', reject).end();
        });
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        assert.equal(response.statusCode, mode === 'previous' ? 200 : 404);
        assert.equal(response.headers['content-length'], String(Buffer.byteLength(expected)));
        assert.equal(response.headers['x-content-type-options'], 'nosniff');
        assert.equal(Buffer.concat(chunks).toString(), method === 'HEAD' ? '' : expected);
      }
    }
    found.add(owner);
  }
  assert.equal(found.size, 2);
}
console.log('Offline Tor test passed (' + mode + ').');
