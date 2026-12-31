import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const temp = mkdtempSync(path.join(tmpdir(), 'pages-404-'));
const shared = 'a'.repeat(56) + '.onion';
const independent = 'b'.repeat(56) + '.onion';
const domain = 'example.test';
const custom = '<h1>404 – Seite fehlt</h1>';
const index = '<h1>SPA home</h1>';
let child, port, cookie, siteId;

function request(host, pathname, method = 'GET', accept = 'text/html', session = '') {
  return new Promise((resolve, reject) => {
    const headers = { Host: host, Accept: accept, Cookie: session };
    httpRequest({ hostname: '127.0.0.1', port, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
}

async function api(route, method = 'GET', input) {
  const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie || '' }, body: JSON.stringify(input)
  });
  assert.ok(res.ok, `${method} ${route} returned ${res.status}`);
  if (route === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
  return res.json();
}

before(async () => {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const password = randomUUID();
  child = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PORT: String(port), DATA_DIR: temp, APP_HIDDEN_SERVICE: shared,
      PAGES_DISABLE_AUTH: 'false', PAGES_ADMIN_PASSWORD: password,
      TOR_SITE_SOCKET_DIR: path.join(temp, 'sockets'), TOR_CONTROL_SOCKET: path.join(temp, 'no-tor'),
      TOR_CONTROL_COOKIE: path.join(temp, 'no-cookie') }
  });
  for (let i = 0; i < 80; i++) {
    if (await api('health').catch(() => null)) break;
    await sleep(50);
  }
  await api('auth/login', 'POST', { password });
  await api('settings', 'PATCH', { ignore_local_visits: false });
  for (const slug of ['normal', 'spa', 'spa-no-index', 'plain', 'draft', 'listing', 'linked']) {
    const site = await api('sites', 'POST', { name: slug, slug, cors: true, published: slug !== 'draft',
      directory_listing: slug === 'listing', spa_fallback: slug.startsWith('spa') });
    const dir = path.join(temp, 'sites', String(site.id));
    mkdirSync(path.join(dir, 'empty'));
    if (slug === 'spa-no-index') rmSync(path.join(dir, 'index.html'));
    else writeFileSync(path.join(dir, 'index.html'), index);
    if (slug === 'linked') symlinkSync('../outside.html', path.join(dir, '404.html'));
    else if (slug !== 'plain') writeFileSync(path.join(dir, '404.html'), custom);
    if (slug === 'normal') siteId = site.id;
  }
  writeFileSync(path.join(temp, 'sites', 'outside.html'), 'private');
  await api(`sites/${siteId}`, 'PATCH', { domains: [domain] });
  // Seed the hostname in this disposable database only. No Tor network is required.
  const db = new DatabaseSync(path.join(temp, 'pages.sqlite'));
  try {
    db.prepare(`INSERT INTO onion_services (site_id, hostname, created_at, updated_at)
                VALUES (?, ?, datetime('now'), datetime('now'))`).run(siteId, independent);
  } finally { db.close(); }
});

after(async () => {
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
  rmSync(temp, { recursive: true, force: true });
});

const routes = [
  ['local', 'umbrel.local', '/p/normal'],
  ['shared Onion', shared, '/p/normal'],
  ['custom domain', domain, ''],
  ['independent Onion', independent, '']
];

for (const method of ['GET', 'HEAD']) {
  async function check(host, url, status, body, accept = 'text/html', session = '') {
    const response = await request(host, url, method, accept, session);
    assert.equal(response.status, status, method + ' ' + url);
    assert.equal(response.body, method === 'HEAD' ? '' : body);
    assert.equal(response.headers['content-length'], String(Buffer.byteLength(body)));
    if (body === custom || body === index) {
      assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(response.headers['cache-control'], 'no-cache');
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      assert.equal(response.headers['x-frame-options'], 'SAMEORIGIN');
      assert.equal(response.headers['referrer-policy'], 'strict-origin-when-cross-origin');
      assert.equal(response.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
      assert.equal(response.headers['access-control-allow-origin'], '*');
    }
  }

  for (const [label, host, prefix] of routes) {
    for (const suffix of ['/missing', '/empty/']) {
      test(`${method} ${label} ${suffix} returns the custom 404`, async () => {
        const { views } = await api(`sites/${siteId}`);
        await check(host, prefix + suffix, 404, custom);
        assert.equal((await api(`sites/${siteId}`)).views, views);
      });
    }
  }
  test(`${method} existing files including a direct 404.html request stay 200`, async () => {
    await check(domain, '/', 200, index);
    await check(domain, '/404.html', 200, custom);
  });
  test(`${method} SPA returns its index for a missing HTML route`, async () => {
    await check('localhost', '/p/spa/article', 200, index);
  });
  test(`${method} SPA cannot replace missing assets with HTML`, async () => {
    await check('localhost', '/p/spa/missing.css', 404, custom, 'text/css');
  });
  test(`${method} SPA respects disabled directory listings`, async () => {
    await check('localhost', '/p/spa/empty/', 404, custom);
  });
  test(`${method} SPA without an index uses the custom 404`, async () => {
    await check('localhost', '/p/spa-no-index/article', 404, custom);
  });
  test(`${method} no custom page or a symlink uses plain 404`, async () => {
    for (const slug of ['plain', 'linked']) {
      for (const suffix of ['missing', 'empty/']) await check('localhost', `/p/${slug}/${suffix}`, 404, 'Not found');
    }
    await check('localhost', '/p/linked/404.html', 400, 'Invalid path');
  });
  test(`${method} draft requires authenticated preview`, async () => {
    const url = '/p/draft/missing?preview=1';
    await check('localhost', url, 404, 'Website is not published');
    await check('localhost', url, 404, custom, 'text/html', cookie);
  });
  test(`${method} independent Onion keeps reserved routes private`, async () => {
    for (const url of ['/api/health', '/admin', '/p/normal/', '/template-preview/docs/']) {
      await check(independent, url, 404, 'Not found');
    }
  });
}
test('Enabled directory listing takes precedence over 404.html', async () => {
  const res = await request('localhost', '/p/listing/empty/');
  assert.equal(res.status, 200);
  assert.match(res.body, /This folder is empty/);
});
