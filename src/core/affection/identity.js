const __channel = require('../../shared.cjs').channel;
('use strict');

const { randomUUID } = require('node:crypto');
const language = require('../../../lang/affection-identity.json');

const REQUEST_CHANNEL = __channel('identity:request');
const RESPONSE_CHANNEL = __channel('identity:response');
const positiveId = (value) => {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    return null;
  }
  const text = String(value == null ? '' : value).trim();
  return /^[1-9]\d{0,19}$/.test(text) ? text : null;
};
const cleanUuid = (value) => {
  const text = String(value || '')
    .replace(/-/g, '')
    .toLowerCase();
  return /^[0-9a-f]{32}$/.test(text) ? text : null;
};
const cleanName = (value) =>
  typeof value === 'string' && value.trim().length <= 50 && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : '';

function makeQuery(input = {}) {
  if (!input || typeof input !== 'object') {
    return null;
  }
  if (input.platform === 'qq') {
    const qq = positiveId(input.userId);
    return qq ? { key: `qq:${qq}`, args: { qq } } : null;
  }
  if (input.platform !== 'mc') {
    return null;
  }
  const mcName = cleanName(input.mcName);
  const uuid = cleanUuid(input.uuid);
  if (input.uuid && !uuid) {
    return null;
  }
  if (!mcName && !uuid) {
    return null;
  }
  return {
    key: `mc:${mcName.toLowerCase()}:${uuid || ''}`,
    args: {
      ...(mcName ? { mcName } : {}),
      ...(uuid ? { uuid } : {}),
    },
  };
}

// This verifies the transport contract, not user-supplied enrichment. Only call it
// for responses correlated to this resolver's private pending request IDs.
function validateBinding(data, query) {
  if (
    !data ||
    data.verified !== true ||
    data.source !== 'account' ||
    typeof data.bound !== 'boolean'
  ) {
    return { status: 'conflict', verified: false, profile: null, error: 'INVALID_ACCOUNT_PROOF' };
  }
  const qq = data.qq == null ? null : positiveId(data.qq);
  if ((data.qq != null && !qq) || (query.args.qq && qq !== query.args.qq)) {
    return { status: 'conflict', verified: false, profile: null, error: 'QQ_MISMATCH' };
  }
  if (!data.bound) {
    return { status: 'unbound', verified: true, profile: null, binding: { ...data, qq } };
  }
  const accountId = positiveId(data.accountId);
  if (!accountId || !Array.isArray(data.players) || data.players.length > 100) {
    return {
      status: 'conflict',
      verified: false,
      profile: null,
      error: 'INVALID_ACCOUNT_IDENTITY',
    };
  }
  const players = [];
  const ids = new Set();
  const names = new Set();
  const uuids = new Set();
  for (const player of data.players) {
    const id = positiveId(player && player.id);
    const name = cleanName(player && player.name);
    const uuid = player && player.uuid != null ? cleanUuid(player.uuid) : null;
    if (
      !id ||
      !name ||
      (player.uuid != null && !uuid) ||
      ids.has(id) ||
      names.has(name.toLowerCase()) ||
      (uuid && uuids.has(uuid))
    ) {
      return {
        status: 'conflict',
        verified: false,
        profile: null,
        error: 'AMBIGUOUS_ACCOUNT_PLAYERS',
      };
    }
    ids.add(id);
    names.add(name.toLowerCase());
    if (uuid) {
      uuids.add(uuid);
    }
    players.push({ id, name, ...(uuid ? { uuid } : {}) });
  }
  if (query.args.mcName && !names.has(query.args.mcName.toLowerCase())) {
    return { status: 'conflict', verified: false, profile: null, error: 'PLAYER_MISMATCH' };
  }
  if (query.args.uuid) {
    const target = query.args.mcName
      ? players.find((p) => p.name.toLowerCase() === query.args.mcName.toLowerCase())
      : null;
    // An absent mapping is not guessed from OfflinePlayer hashes. UUID-only
    // resolution, however, requires an actual matching Account mapping.
    if (
      (target && target.uuid && target.uuid !== query.args.uuid) ||
      (!query.args.mcName && !uuids.has(query.args.uuid))
    ) {
      return { status: 'conflict', verified: false, profile: null, error: 'UUID_MISMATCH' };
    }
  }
  const playerNames = players.map((p) => p.name);
  if (
    data.playerNames != null &&
    (!Array.isArray(data.playerNames) ||
      data.playerNames.length !== playerNames.length ||
      data.playerNames.some((n) => !names.has(String(n).toLowerCase())))
  ) {
    return { status: 'conflict', verified: false, profile: null, error: 'PLAYER_LIST_MISMATCH' };
  }
  return {
    status: 'bound',
    verified: true,
    profile: null,
    binding: {
      verified: true,
      source: 'account',
      authoritative: true,
      bound: true,
      accountId,
      qq,
      playerNames,
      players,
      qqBindingStatus: qq
        ? 'numeric'
        : data.qqBindingStatus === 'oauth-only'
          ? 'oauth-only'
          : 'unknown',
      ...(players.length === 1 && players[0].uuid ? { playerUuid: players[0].uuid } : {}),
    },
  };
}

function createIdentityResolver(options = {}) {
  const { publish, subscribe, store } = options;
  if (
    typeof publish !== 'function' ||
    typeof subscribe !== 'function' ||
    !store ||
    typeof store.mergeVerifiedBinding !== 'function'
  ) {
    throw new TypeError(
      'Identity resolver requires publish, subscribe and a verified-binding store'
    );
  }
  const now = options.now || Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? 60000;
  const timeoutMs = options.timeoutMs ?? 3000;
  const syncIntervalMs = options.syncIntervalMs ?? 300000;
  const maxProfiles = Math.min(500, Math.max(1, options.maxProfiles || 500));
  const maxPending = Math.min(128, Math.max(1, options.maxPending || 32));
  const cache = new Map();
  const pending = new Map();
  const inflight = new Map();
  let stopped = false;
  let interval = null;
  let syncPromise = null;
  const report = (key, error) => {
    if (typeof options.log === 'function') {
      options.log(language[key] || key, error || '');
    }
  };
  const unavailable = (error) => ({ status: 'unavailable', verified: false, profile: null, error });
  function settle(id, response) {
    const entry = pending.get(id);
    if (!entry) {
      return;
    }
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(response);
  }
  const unsubscribe = subscribe(RESPONSE_CHANNEL, (packet) => {
    if (stopped) {
      return;
    }
    try {
      if (typeof packet === 'string') {
        packet = JSON.parse(packet);
      }
    } catch (_) {
      return;
    }
    if (!packet || typeof packet.id !== 'string' || !pending.has(packet.id)) {
      return;
    }
    settle(packet.id, packet);
  });
  function request(query) {
    if (stopped) {
      return Promise.resolve({ success: false, error: 'IDENTITY_STOPPED' });
    }
    if (pending.size >= maxPending) {
      return Promise.resolve({ success: false, error: 'IDENTITY_BUSY' });
    }
    return new Promise((resolve) => {
      const id = `identity_${randomUUID()}`;
      const timer = setTimeout(
        () => settle(id, { success: false, error: 'IDENTITY_TIMEOUT' }),
        timeoutMs
      );
      pending.set(id, { resolve, timer });
      try {
        const sent = publish(REQUEST_CHANNEL, { id, tool: 'account_binding', args: query.args });
        if (sent === false) {
          settle(id, { success: false, error: 'IDENTITY_DISCONNECTED' });
        } else if (sent && typeof sent.then === 'function') {
          sent.catch(() => settle(id, { success: false, error: 'IDENTITY_PUBLISH_FAILED' }));
        }
      } catch (_) {
        settle(id, { success: false, error: 'IDENTITY_PUBLISH_FAILED' });
      }
    });
  }
  async function resolveIdentity(input, resolveOptions = {}) {
    const query = makeQuery(input);
    if (!query) {
      return { status: 'invalid', verified: false, profile: null, error: 'INVALID_IDENTITY_QUERY' };
    }
    if (stopped) {
      return unavailable('IDENTITY_STOPPED');
    }
    const cached = cache.get(query.key);
    if (!resolveOptions.force && cached && cached.expires > now()) {
      if (cached.result.status === 'bound' && typeof store.getProfile === 'function') {
        try {
          const key =
            cached.result.profile && (cached.result.profile.key || cached.result.profile.id);
          const profile = key ? await store.getProfile(key) : null;
          if (!profile) {
            return unavailable('CACHED_PROFILE_MISSING');
          }
          const ids = profile.identities;
          if (
            ids &&
            ((query.args.qq &&
              (!Array.isArray(ids.qq) || !ids.qq.map(String).includes(query.args.qq))) ||
              (query.args.mcName &&
                (!Array.isArray(ids.playerNames) ||
                  !ids.playerNames.some(
                    (n) => String(n).toLowerCase() === query.args.mcName.toLowerCase()
                  ))))
          ) {
            cache.delete(query.key);
            return unavailable('CACHED_IDENTITY_DETACHED');
          }
          return { ...cached.result, profile };
        } catch (_) {
          return unavailable('CACHED_PROFILE_FAILED');
        }
      }
      return cached.result;
    }
    if (inflight.has(query.key)) {
      return inflight.get(query.key);
    }
    const work = (async () => {
      const packet = await request(query);
      if (stopped) {
        return unavailable('IDENTITY_STOPPED');
      }
      if (packet.success !== true) {
        cache.delete(query.key);
        const error = String(packet.error || 'IDENTITY_UNAVAILABLE');
        report('unavailable', error);
        return /AMBIGU|CONFLICT|MISMATCH/i.test(error)
          ? { status: 'conflict', verified: false, profile: null, error }
          : unavailable(error);
      }
      const result = validateBinding(packet.data, query);
      if (result.status === 'bound') {
        try {
          const merged = await store.mergeVerifiedBinding(result.binding);
          if (
            !merged ||
            merged.success === false ||
            merged.conflict ||
            merged.status === 'conflict' ||
            merged.ok === false
          ) {
            cache.delete(query.key);
            return {
              status: 'conflict',
              verified: false,
              profile: null,
              error: (merged && merged.error) || 'STORE_BINDING_CONFLICT',
            };
          }
          result.profile = merged.profile || merged;
        } catch (error) {
          cache.delete(query.key);
          return error && /CONFLICT/i.test(String(error.code || ''))
            ? { status: 'conflict', verified: false, profile: null, error: error.code }
            : unavailable('STORE_BINDING_FAILED');
        }
      } else if (result.status === 'unbound' && typeof store.clearVerifiedBinding === 'function') {
        try {
          await store.clearVerifiedBinding({
            qq: query.args.qq,
            mcName: query.args.mcName,
            uuid: query.args.uuid,
            source: 'account',
            verified: true,
          });
        } catch (_) {
          return unavailable('STORE_UNBIND_FAILED');
        }
      }
      if (result.verified) {
        // Cache only the queried transport identity, never synthesize QQ
        // aliases from a name query (or vice versa).
        if (cache.size >= 2000) {
          cache.delete(cache.keys().next().value);
        }
        cache.set(query.key, { expires: now() + cacheTtlMs, result });
      } else {
        cache.delete(query.key);
      }
      return result;
    })();
    inflight.set(query.key, work);
    try {
      return await work;
    } finally {
      inflight.delete(query.key);
    }
  }
  function syncKnownProfiles() {
    if (syncPromise) {
      return syncPromise;
    }
    syncPromise = (async () => {
      if (stopped || typeof store.listProfiles !== 'function') {
        return { attempted: 0 };
      }
      const profiles = await store.listProfiles();
      if (!Array.isArray(profiles)) {
        return { attempted: 0 };
      }
      const lookups = new Map();
      for (const p of profiles) {
        if (!p || typeof p !== 'object') {
          continue;
        }
        if (p.isolatedFor) {
          continue;
        }
        const identities = p.identities && typeof p.identities === 'object' ? p.identities : {};
        const qqs = Array.isArray(identities.qq)
          ? identities.qq
          : Array.isArray(p.qq)
            ? p.qq
            : [p.qq];
        const legacyQQ =
          p.migration && Array.isArray(p.migration.legacyQQ) ? p.migration.legacyQQ : [];
        // Legacy QQ values are lookup candidates only, never proof.
        for (const qq of [...qqs, ...legacyQQ]) {
          if (positiveId(qq)) {
            lookups.set(`qq:${positiveId(qq)}`, { platform: 'qq', userId: qq });
          }
          if (lookups.size >= maxProfiles) {
            break;
          }
        }
        if (lookups.size >= maxProfiles) {
          break;
        }
        const names = Array.isArray(identities.playerNames) ? identities.playerNames : [p.name];
        for (const candidate of names) {
          const name = cleanName(candidate);
          if (name && !/^(?:QQ_|qq:|account:)/i.test(name)) {
            lookups.set(`mc:${name.toLowerCase()}`, {
              platform: 'mc',
              mcName: name,
              ...(names.length === 1 && identities.playerUuid
                ? { uuid: identities.playerUuid }
                : {}),
            });
          }
          if (lookups.size >= maxProfiles) {
            break;
          }
        }
        if (lookups.size >= maxProfiles) {
          break;
        }
      }
      let attempted = 0;
      for (const input of lookups.values()) {
        if (stopped) {
          break;
        }
        await resolveIdentity(input, { force: true });
        attempted++;
      }
      return { attempted };
    })()
      .catch((error) => {
        report('syncFailed', error && error.message);
        return { attempted: 0, error: 'IDENTITY_SYNC_FAILED' };
      })
      .finally(() => {
        syncPromise = null;
      });
    return syncPromise;
  }
  function start() {
    if (stopped || interval) {
      return;
    }
    void syncKnownProfiles();
    if (syncIntervalMs > 0) {
      interval = setInterval(() => {
        void syncKnownProfiles();
      }, syncIntervalMs);
      if (interval.unref) {
        interval.unref();
      }
    }
  }
  function stop() {
    stopped = true;
    if (interval) {
      clearInterval(interval);
    }
    interval = null;
    for (const id of pending.keys()) {
      settle(id, { success: false, error: 'IDENTITY_STOPPED' });
    }
    if (typeof unsubscribe === 'function') {
      unsubscribe();
    }
    cache.clear();
  }
  return { resolveIdentity, syncKnownProfiles, start, stop };
}

let defaultResolver = null;
function initIdentityResolver(options = {}) {
  if (defaultResolver) {
    return defaultResolver;
  }
  const redis = options.redisClient || require('../../client/redis').redisClient;
  defaultResolver = createIdentityResolver({
    ...options,
    store: options.store || require('./index'),
    publish: options.publish || ((channel, packet) => redis.publish(channel, packet)),
    subscribe: options.subscribe || ((channel, handler) => redis.subscribe(channel, handler)),
  });
  if (options.autoStart !== false) {
    defaultResolver.start();
  }
  return defaultResolver;
}
function resolveIdentity(input, options) {
  return defaultResolver
    ? defaultResolver.resolveIdentity(input, options)
    : Promise.resolve({
        status: 'unavailable',
        verified: false,
        profile: null,
        error: 'IDENTITY_NOT_INITIALIZED',
      });
}
function syncKnownProfiles() {
  return defaultResolver ? defaultResolver.syncKnownProfiles() : Promise.resolve({ attempted: 0 });
}
function stopIdentityResolver() {
  if (defaultResolver) {
    defaultResolver.stop();
  }
  defaultResolver = null;
}

module.exports = {
  REQUEST_CHANNEL,
  RESPONSE_CHANNEL,
  createIdentityResolver,
  initIdentityResolver,
  resolveIdentity,
  syncKnownProfiles,
  stopIdentityResolver,
};
