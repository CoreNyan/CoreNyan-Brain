'use strict';
const { forIdentity } = require('./identity-bindings.cjs');
// A CHAT account has one subscription scope, independent of disposable conversations.
function migrate(data, profile) {
  const before = JSON.stringify(data.scopes);
  const groups = new Map();
  for (const [key, s] of Object.entries(data.scopes)) {
    const match = /^chat:([a-f0-9-]{36})(?::[a-f0-9-]{36})?$/.exec(key);
    if (!match) {
      continue;
    }
    const account = match[1];
    if (s.chatContext?.accountId !== account || s.chatContext?.authenticated !== true) {
      continue;
    }
    const actor = 'chat:' + account;
    const rooms = forIdentity(data, actor, profile);
    const mine = new Set(rooms.map((r) => r.key));
    const target = groups.get(actor) || {
      ...s,
      bindings: [],
      alerts: {},
      chatContext: {
        platform: 'chat',
        authenticated: true,
        accountId: account,
        username: s.chatContext.username,
      },
    };
    for (const b of s.bindings) {
      if (mine.has(b.key) && !target.bindings.some((v) => v.key === b.key)) {
        target.bindings.push({ qq: actor, key: b.key });
      }
    }
    for (const [room, a] of Object.entries(s.alerts)) {
      if (mine.has(room)) {
        const prior = target.alerts[room];
        const rank = { armed: 0, notified: 1, unknown: 2, pending: 3 };
        if (!prior || (rank[a.phase] ?? 2) > (rank[prior.phase] ?? 2)) {
          target.alerts[room] = a;
        }
      }
    }
    target.revision = Math.max(target.revision, s.revision);
    target.lastPoll = Math.max(target.lastPoll, s.lastPoll);
    groups.set(actor, target);
    delete data.scopes[key];
  }
  for (const [key, s] of groups) {
    data.scopes[key] = s;
  }
  return before !== JSON.stringify(data.scopes);
}
module.exports = { migrate };
