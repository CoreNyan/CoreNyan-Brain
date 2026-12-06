'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { reconcile, forIdentity, projectScope } = require('./identity-bindings.cjs');
const channelIdentity = require(require('../../shared.cjs').ROOT + '/sit-context.cjs');
const id = (v) => {
  const s = String(v || '');
  if (!/^(?:[1-9]\d{4,15}|chat:[a-f0-9-]{36}|telegram:\d{1,20}:\d{1,20})$/.test(s)) {
    throw Error('SIT_INVALID_QQ');
  }
  return s;
};
function room(building, number) {
  if (
    !/^\d{1,2}$/.test(String(building)) ||
    Number(building) < 1 ||
    !/^\d{3,4}$/.test(String(number))
  ) {
    throw Error('SIT_INVALID_ROOM');
  }
  return {
    building: String(building).padStart(2, '0'),
    room: String(number),
    key: String(building).padStart(2, '0') + ':' + String(number),
  };
}
function scopeOf(ctx) {
  if (ctx.platform === 'telegram') {
    return channelIdentity.scope(ctx);
  }
  if (ctx.platform === 'chat') {
    return (
      'chat:' + require(require('../../shared.cjs').ROOT + '/chat-contract.cjs').principal(ctx)
    );
  }
  return ctx.isGroup ? 'group:' + id(ctx.groupId) : 'private:' + id(ctx.userId);
}
function createStore({ file, profile, recognize = () => null, policy, now = Date.now }) {
  let queue = Promise.resolve();
  async function read() {
    try {
      const d = JSON.parse(await fs.readFile(file, 'utf8'));
      if (![1, 2].includes(d.version) || !d.scopes) {
        throw Error('SIT_STATE_INVALID');
      }
      return d;
    } catch (e) {
      if (e.code === 'ENOENT') {
        return { version: 1, scopes: {} };
      }
      throw e;
    }
  }
  async function write(d) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  async function execute(op, args = {}, ctx = {}) {
    const data = await read();
    const p = policy();
    // Resolve once per operation. Persist only actual binding authors, never guessed aliases.
    const identities = new Map();
    const recognized = (actor) => {
      if (!identities.has(actor)) {
        identities.set(actor, recognize(actor));
      }
      return identities.get(actor);
    };
    const matches = (actor) => forIdentity(data, actor, profile, recognized);
    const reconciled = reconcile(data, profile);
    const migrated = require('./chat-scopes.cjs').migrate(
      data,
      (actor) => recognized(actor) || profile(actor, false)
    );
    let detached = false;
    for (const scope of Object.values(data.scopes)) {
      const refs = scope.bindings.filter((ref) => matches(ref.qq).some((b) => b.key === ref.key));
      if (refs.length !== scope.bindings.length) {
        scope.bindings = refs;
        for (const k of Object.keys(scope.alerts)) {
          if (!refs.some((b) => b.key === k)) {
            delete scope.alerts[k];
          }
        }
        scope.revision++;
        detached = true;
      }
    }
    if (reconciled || migrated || detached) {
      await write(data);
    }
    const project = (s) => projectScope(data, s, profile, recognized);
    const own = (actor) => [
      ...new Map(matches(actor).map((b) => [b.key, { ...b, qq: actor }])).values(),
    ];
    if (op === 'snapshot') {
      return Object.entries(data.scopes).map(([key, s]) => ({ key, ...project(s) }));
    }
    const key = scopeOf(ctx);
    const actor = id(ctx.platform === 'telegram' ? channelIdentity.actor(ctx) : ctx.userId);
    const admin = ctx.sitAdmin === true;
    const s = data.scopes[key] || {
      bindings: [],
      alerts: {},
      pollMs: p.pollMs,
      lastPoll: 0,
      revision: 0,
    };
    if (ctx.platform === 'chat') {
      s.chatContext = {
        platform: 'chat',
        authenticated: true,
        accountId: ctx.accountId,
        username: ctx.username,
      };
    }
    if (ctx.platform === 'telegram') {
      s.channelContext = channelIdentity.delivery(ctx);
    }
    if (op === 'list') {
      const mine = own(actor);
      const view = project(s);
      const bindings =
        admin && ctx.platform !== 'chat'
          ? view.bindings
              .filter((b) => !mine.some((m) => m.key === b.key && m.qq === b.qq))
              .concat(mine)
          : mine;
      return {
        ...view,
        bindings,
        ownBindings: mine,
        alerts:
          admin && ctx.platform !== 'chat'
            ? s.alerts
            : Object.fromEntries(
                Object.entries(s.alerts).filter(([k]) => mine.some((b) => b.key === k))
              ),
      };
    }
    if (op === 'bind' || op === 'unbind') {
      const qq = id(args.qq || actor);
      if (qq !== actor && (['chat', 'telegram'].includes(ctx.platform) || !admin)) {
        throw Error('SIT_ADMIN_REQUIRED');
      }
      const r = room(args.building, args.room);
      const identity = profile(qq, op === 'bind');
      if (!identity?.key) {
        throw Error('SIT_AFFECTION_UNAVAILABLE');
      }
      const mine = matches(qq);
      const existing = mine.find((b) => b.key === r.key);
      if (op === 'bind') {
        if (
          (!existing && mine.length >= p.maxBindingsPerUser) ||
          new Set([...s.bindings.map((b) => b.key), r.key]).size > p.maxRoomsPerScope
        ) {
          throw Error('SIT_BINDING_LIMIT');
        }
        const authored = forIdentity(data, qq, profile).find((b) => b.key === r.key);
        if (!authored) {
          data.bindings.push({
            ...r,
            profileKey: identity.key,
            identities: [qq],
            qq,
            nickname: String(args.nickname || qq).slice(0, 80),
            createdAt: now(),
          });
        } else if (!authored.identities.includes(qq)) {
          authored.identities.push(qq);
        }
        if (!s.bindings.some((b) => b.qq === qq && b.key === r.key)) {
          s.bindings.push({ qq, key: r.key });
        }
      } else {
        if (!existing) {
          throw Error('SIT_NOT_BOUND');
        }
        const removed = mine.filter((b) => b.key === r.key);
        data.bindings = data.bindings.filter((b) => !removed.includes(b));
        for (const scope of new Set([...Object.values(data.scopes), s])) {
          const prior = scope.bindings.length;
          scope.bindings = scope.bindings.filter(
            (b) => b.key !== r.key || matches(b.qq).some((v) => v.key === r.key)
          );
          if (!scope.bindings.some((b) => b.key === r.key)) {
            delete scope.alerts[r.key];
          }
          if (prior !== scope.bindings.length) {
            scope.revision++;
          }
        }
      }
    } else if (op === 'alertAdd' || op === 'alertRemove') {
      const explicit = args.building !== undefined;
      if (explicit && !admin) {
        throw Error('SIT_ADMIN_REQUIRED');
      }
      const keys = explicit
        ? [room(args.building, args.room).key]
        : [...new Set(own(actor).map((b) => b.key))];
      if (ctx.platform === 'chat' && keys.some((k) => !own(actor).some((b) => b.key === k))) {
        throw Error('SIT_NOT_BOUND');
      }
      if (
        !keys.length ||
        keys.some(
          (k) => !s.bindings.some((b) => b.key === k) && !own(actor).some((b) => b.key === k)
        )
      ) {
        throw Error('SIT_NOT_BOUND');
      }
      const threshold = Number(args.threshold ?? p.defaultThreshold);
      if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1000) {
        throw Error('SIT_INVALID_THRESHOLD');
      }
      if (op === 'alertAdd') {
        if (new Set([...s.bindings.map((b) => b.key), ...keys]).size > p.maxRoomsPerScope) {
          throw Error('SIT_BINDING_LIMIT');
        }
        for (const k of keys) {
          if (
            own(actor).some((b) => b.key === k) &&
            !s.bindings.some((b) => b.key === k && b.qq === actor)
          ) {
            s.bindings.push({ qq: actor, key: k });
          }
        }
      }
      for (const k of keys) {
        if (op === 'alertRemove') {
          delete s.alerts[k];
        } else {
          s.alerts[k] = { threshold, phase: 'armed', token: null };
        }
      }
      s.lastPoll = 0;
    } else if (op === 'setPoll') {
      if (!admin) {
        throw Error('SIT_ADMIN_REQUIRED');
      }
      const ms = Number(args.ms);
      if (!Number.isInteger(ms) || ms < p.minPollMs || ms > p.maxPollMs) {
        throw Error('SIT_INVALID_POLL');
      }
      s.pollMs = ms;
    } else if (['polled', 'recover', 'claim', 'settle'].includes(op)) {
      // Internal scheduler operations are not in the model tool registry.
      if (ctx.sitScheduler !== true) {
        throw Error('SIT_INTERNAL_ONLY');
      }
      if (args.revision !== undefined && args.revision !== s.revision) {
        return null;
      }
      if (op === 'polled') {
        s.lastPoll = now();
      } else {
        const alert = s.alerts[args.key];
        if (!alert) {
          return null;
        }
        if (op === 'recover') {
          alert.phase = 'armed';
          alert.token = null;
        }
        if (op === 'claim') {
          if (alert.phase !== 'armed') {
            return null;
          }
          alert.phase = 'pending';
          alert.token = randomUUID();
          alert.claimedAt = now();
        }
        if (op === 'settle') {
          if (alert.token !== args.token) {
            return null;
          }
          alert.phase =
            args.outcome === 'sent'
              ? 'notified'
              : args.outcome === 'notSubmitted'
                ? 'armed'
                : 'unknown';
        }
      }
      data.scopes[key] = s;
      await write(data);
      return op === 'claim' ? s.alerts[args.key].token : true;
    } else {
      throw Error('SIT_UNKNOWN_STATE_OPERATION');
    }
    // Mutations invalidate in-flight poll snapshots, including membership changes.
    s.revision++;
    data.scopes[key] = s;
    await write(data);
    return project(s);
  }
  return {
    execute(op, args, ctx) {
      const task = queue.then(() => execute(op, args, ctx));
      queue = task.catch(() => {});
      return task;
    },
  };
}
let store;
function execute(op, args, ctx) {
  if (!store) {
    store = createStore({
      file: path.resolve(__dirname, '../../../data/sit-bindings.json'),
      profile: (qq, create) =>
        qq.startsWith('telegram:')
          ? { key: qq }
          : qq.startsWith('chat:')
            ? require('../affection').getChatProfile(qq.slice(5), 'CHAT 管理员', { create })
            : require('../affection').getQQProfile(qq, { create }),
      recognize: (qq) => {
        const match = /^telegram:(\d+):(\d+)$/.exec(qq);
        return match
          ? require('../affection/recognition.cjs').recognizedProfile(
              'telegram',
              match[2],
              match[1]
            )
          : null;
      },
      policy: () => require('../../shared.cjs').config().sit,
    });
  }
  return store.execute(op, args, ctx);
}
module.exports = { createStore, execute, room, scopeOf };
