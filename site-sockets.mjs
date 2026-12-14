import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { once } from 'node:events';

const directory = process.env.TOR_SITE_SOCKET_DIR || '/site-socket';
const listeners = new Map();
export const siteSocketCount = () => listeners.size;

// This directory belongs to a single Pages instance. Remove only our stale
// sockets, including the legacy endpoint, never files, directories or links.
export function cleanSiteSockets() {
  if (!path.isAbsolute(directory) || !/^[a-zA-Z0-9_./-]+$/.test(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSocket() && /^(?:pages|site-[a-f0-9]{32})\.sock$/.test(entry.name)) {
      unlinkSync(path.join(directory, entry.name));
    }
  }
}

export function hasSiteSocket(siteId, hostname) {
  const active = listeners.get(siteId);
  return active?.hostname === hostname && active.server.listening &&
    lstatSync(active.path, { throwIfNoEntry: false })?.ino === active.inode;
}

export function closeSiteSocket(siteId) {
  const active = listeners.get(siteId);
  if (!active) return;
  listeners.delete(siteId);
  active.close();
}

export function closeSiteSockets() {
  for (const siteId of listeners.keys()) closeSiteSocket(siteId);
}

// Never reuse a target, even on regeneration or a failed DEL_ONION. Only
// commit the binding after Tor has returned the expected service identity.
export async function openSiteSocket(siteId, servePublishedSite) {
  const socketPath = path.join(directory, 'site-' + randomBytes(16).toString('hex') + '.sock');
  if (!path.isAbsolute(socketPath) || !/^\/[a-zA-Z0-9_./-]+$/.test(socketPath) || Buffer.byteLength(socketPath) > 103) {
    throw new Error('Invalid or overlong Tor site socket path');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const server = http.createServer((req, res) => {
    try {
      if (listeners.get(siteId) === binding) {
        return servePublishedSite(req, res, siteId, binding.hostname);
      }
      res.writeHead(404).end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(400).end();
    }
  });
  const binding = {
    server, path: socketPath,
    activate(hostname) {
      closeSiteSocket(siteId);
      binding.hostname = hostname;
      listeners.set(siteId, binding);
    },
    close() {
      server.close();
      server.closeAllConnections();
    }
  };
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    chmodSync(socketPath, 0o600);
    binding.inode = lstatSync(socketPath).ino;
    return binding;
  } catch (error) {
    binding.close();
    throw error;
  }
}
