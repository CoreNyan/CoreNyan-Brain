'use strict';
const https = require('node:https');
const net = require('node:net');
const config = require('./config/cloud-sync.json');
function createGithubRouteResolver({ lookup, probe, now = Date.now } = {}) {
  let active = false;
  let cached = null;
  let pending = null;
  const resolve =
    lookup ||
    (() =>
      new Promise((resolve, reject) => {
        const req = https.get(
          config.dnsResolver,
          { family: 4, headers: { Accept: 'application/dns-json' } },
          (res) => {
            const chunks = [];
            let bytes = 0;
            res.on('data', (c) => {
              bytes += c.length;
              if (bytes > 65536) {
                req.destroy(Error('DNS_RESPONSE_TOO_LARGE'));
              } else {
                chunks.push(c);
              }
            });
            res.on('error', reject);
            res.on('end', () => {
              try {
                if (res.statusCode !== 200) {
                  throw Error('DNS_LOOKUP_FAILED');
                }
                resolve(JSON.parse(Buffer.concat(chunks)));
              } catch (e) {
                reject(e);
              }
            });
          }
        );
        const timer = setTimeout(
          () => req.destroy(Error('DNS_LOOKUP_TIMEOUT')),
          config.dnsTimeoutMs
        );
        req.on('close', () => clearTimeout(timer));
        req.on('error', reject);
      }));
  // A route is usable only after a credential-free HTTPS HEAD with normal hostname/certificate checks.
  const reachable =
    probe ||
    ((ip) =>
      new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: 'github.com',
            servername: 'github.com',
            method: 'HEAD',
            path: '/',
            agent: false,
            family: 4,
            autoSelectFamily: false,
            lookup: (_host, _opts, cb) => cb(null, ip, 4),
          },
          (res) => {
            res.resume();
            if (res.statusCode >= 200 && res.statusCode < 400) {
              resolve();
            } else {
              reject(Error('GITHUB_PROBE_FAILED'));
            }
          }
        );
        const timer = setTimeout(
          () => req.destroy(Error('GITHUB_PROBE_TIMEOUT')),
          config.routeProbeTimeoutMs
        );
        req.on('close', () => clearTimeout(timer));
        req.on('error', reject);
        req.end();
      }));
  async function refresh() {
    const result = await resolve().catch(() => ({}));
    const answers = (result.Answer || []).filter(
      (a) =>
        String(a.name).toLowerCase().replace(/\.$/, '') === 'github.com' &&
        a.type === 1 &&
        net.isIP(a.data) === 4
    );
    const candidates = new Map();
    for (const a of answers) {
      candidates.set(a.data, Math.max(1, Math.min(300, Number(a.TTL) || 1)));
    }
    for (const ip of config.fallbackAddresses || []) {
      if (net.isIP(ip) === 4 && !candidates.has(ip)) {
        candidates.set(ip, config.routeCacheSeconds);
      }
    }
    if (!candidates.size) {
      throw Error('DNS_NO_GITHUB_IPV4');
    }
    cached = await Promise.any(
      [...candidates].map(async ([ip, ttl]) => {
        await reachable(ip);
        return { ip, until: now() + ttl * 1000 };
      })
    );
  }
  async function args() {
    if (!active) {
      return [];
    }
    if (!cached || cached.until <= now()) {
      if (!pending) {
        pending = refresh().finally(() => (pending = null));
      }
      try {
        await pending;
      } catch {
        return [];
      }
    }
    return ['-c', 'http.curloptResolve=github.com:443:' + cached.ip];
  }
  return {
    activate() {
      active = true;
      cached = null;
    },
    args,
  };
}
module.exports = { createGithubRouteResolver };
