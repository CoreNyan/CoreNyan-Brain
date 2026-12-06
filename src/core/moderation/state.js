const __channel = require('../../shared.cjs').channel;
('use strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const language = require('../prompt/templates.cjs').catalog('moderation-state');
const REQUEST = __channel('agent:qq:moderation:request');
const RESPONSE = __channel('agent:qq:moderation:response');
const STATE = __channel('agent:qq:moderation:state');
const id = (value) => (/^[1-9]\d{4,15}$/.test(String(value || '')) ? String(value) : null);
const stamp = (value) =>
  Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
function createModerationState({
  filePath = null,
  now = Date.now,
  publish,
  timeoutMs = 2500,
} = {}) {
  let records = {};
  let loaded = false;
  let storageError = false;
  const pending = new Map();
  const inflight = new Map();
  const queried = new Map();
  function load() {
    if (loaded) {
      return;
    }
    loaded = true;
    if (!filePath) {
      return;
    }
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (
        data.version !== 1 ||
        !data.records ||
        typeof data.records !== 'object' ||
        Array.isArray(data.records)
      ) {
        throw Error('INVALID_STATE');
      }
      const entries = Object.entries(data.records);
      if (
        entries.length > 5000 ||
        entries.some(
          ([key, r]) =>
            !r ||
            typeof r !== 'object' ||
            !id(r.groupId) ||
            !(id(r.userId) || r.userId === '0') ||
            key !== `${r.groupId}:${r.userId}` ||
            !stamp(r.observedAt) ||
            ![
              'onebot_notice',
              'onebot_get_group_member_list',
              'onebot_get_group_member_info',
            ].includes(r.source) ||
            !(
              (r.indefinite === true && r.userId === '0') ||
              (Number.isFinite(r.mutedUntil) && r.mutedUntil >= 0)
            )
        )
      ) {
        throw Error('INVALID_STATE');
      }
      records = data.records;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        storageError = true;
      }
    }
  }
  function persist() {
    if (!filePath || storageError) {
      return;
    }
    const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const fd = fs.openSync(temp, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: 1, records }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, filePath);
    } catch {
      storageError = true;
    }
  }
  function update(group, user, data) {
    load();
    const key = `${group}:${user}`;
    const previous = records[key];
    if (
      previous &&
      (previous.observedAt > data.observedAt ||
        (previous.observedAt === data.observedAt &&
          previous.source === 'onebot_notice' &&
          data.source !== 'onebot_notice'))
    ) {
      return false;
    }
    records[key] = { groupId: group, userId: user, ...data };
    const keys = Object.keys(records);
    if (keys.length > 5000) {
      for (const k of keys
        .sort((a, b) => records[a].observedAt - records[b].observedAt)
        .slice(0, keys.length - 5000)) {
        delete records[k];
      }
    }
    return true;
  }
  function observe(packet) {
    load();
    if (!packet || typeof packet !== 'object') {
      return false;
    }
    let changed = false;
    const event = packet.moderation;
    if (event && event.source === 'onebot_notice' && event.confirmed === true) {
      const group = id(event.group_id);
      const user = String(event.user_id || '');
      const at = stamp(event.event_time);
      const duration = event.duration;
      if (
        group &&
        (id(user) || user === '0') &&
        at &&
        at <= now() + 60000 &&
        Number.isInteger(duration) &&
        (duration >= 0 || (user === '0' && duration === -1)) &&
        duration <= 2592000 &&
        ['mute', 'unmute'].includes(event.action)
      ) {
        if ((event.action === 'unmute') !== (duration === 0)) {
          return false;
        }
        changed = update(group, user, {
          observedAt: at,
          receivedAt: now(),
          mutedUntil: duration === -1 ? null : duration ? at + duration * 1000 : 0,
          indefinite: duration === -1,
          source: 'onebot_notice',
          actorId: id(event.operator_id),
          scope: user === '0' ? 'group' : 'member',
        });
        if (event.action === 'mute' && user !== '0') {
          try {
            const { messageBufferManager } = require('../pipeline/buffer');
            messageBufferManager.dropPendingSenderMessages(
              `qq_group_${group}`,
              user,
              'ONEBOT_MUTE_CONFIRMED'
            );
          } catch {
            /* ignore */
          }
        }
      }
    }
    const snapshot = packet.moderation_snapshot;
    if (
      snapshot &&
      snapshot.status === 'confirmed' &&
      ['onebot_get_group_member_list', 'onebot_get_group_member_info'].includes(snapshot.source)
    ) {
      const group = id(snapshot.group_id);
      const at = stamp(snapshot.as_of);
      if (group && at && at <= now() + 60000 && Array.isArray(snapshot.members)) {
        for (const row of snapshot.members.slice(0, 5000)) {
          const user = id(row.user_id);
          const until = row.muted_until;
          if (user && Number.isFinite(until) && until >= 0) {
            changed =
              update(group, user, {
                observedAt: at,
                receivedAt: now(),
                mutedUntil: until,
                source: snapshot.source,
                scope: 'member',
              }) || changed;
          }
        }
      }
    }
    // requested/acknowledged/failed actions are NOT observed platform state.
    if (changed) {
      persist();
    }
    return changed;
  }
  function status(groupId, userId) {
    load();
    const group = id(groupId);
    const user = userId === '0' || userId === 0 ? '0' : id(userId);
    const record = records[`${group}:${user}`];
    if (!group || !user || !record) {
      return {
        groupId: group,
        userId: user,
        status: 'unknown',
        reason: 'NO_CONFIRMED_OBSERVATION',
      };
    }
    const at = now();
    const ageMs = Math.max(0, at - record.observedAt);
    let status;
    if (record.indefinite || record.mutedUntil > at) {
      status = ageMs <= 120000 ? 'muted' : 'last_known_muted';
    } else if (
      record.mutedUntil > 0 &&
      !(
        record.source.startsWith('onebot_get_group_member_') &&
        record.mutedUntil <= record.observedAt
      )
    ) {
      status = 'estimated_expired';
    } else {
      status = ageMs <= 120000 ? 'unmuted' : 'last_known_unmuted';
    }
    return {
      ...record,
      status,
      ageMs,
      remainingSeconds: record.indefinite
        ? null
        : Math.max(0, Math.ceil((record.mutedUntil - at) / 1000)),
      storageHealthy: !storageError,
    };
  }
  function receive(packet) {
    if (typeof packet === 'string') {
      try {
        packet = JSON.parse(packet);
      } catch {
        return false;
      }
    }
    const request = pending.get(packet?.id);
    if (!request) {
      return false;
    }
    pending.delete(packet.id);
    clearTimeout(request.timer);
    const data = packet.data;
    if (packet.success === true && data && String(data.group_id) === request.group) {
      observe({ moderation_snapshot: data });
    }
    request.resolve(packet.success === true);
    return true;
  }
  async function refresh(group) {
    if (!id(group) || !publish) {
      return false;
    }
    if (inflight.has(group)) {
      return inflight.get(group);
    }
    if (queried.has(group) && now() - queried.get(group) < 30000) {
      return false;
    }
    if (pending.size >= 16) {
      return false;
    }
    queried.set(group, now());
    if (queried.size > 512) {
      queried.delete(queried.keys().next().value);
    }
    const query = new Promise((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve(false);
      }, timeoutMs);
      pending.set(requestId, { group, timer, resolve });
      try {
        const sent = publish(REQUEST, { id: requestId, group_id: group });
        if (sent === false) {
          clearTimeout(timer);
          pending.delete(requestId);
          resolve(false);
        }
      } catch {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(false);
      }
    });
    inflight.set(group, query);
    try {
      return await query;
    } finally {
      inflight.delete(group);
    }
  }
  async function context(packets = []) {
    const groups = [
      ...new Set(
        packets
          .filter((p) => p.isQq && !p.isPrivate && id(p.groupId || p.group_id))
          .map((p) => String(p.groupId || p.group_id))
      ),
    ].slice(0, 1);
    await Promise.all(groups.map(refresh));
    const rows = [];
    const seen = new Set();
    for (const p of packets) {
      if (!p.isQq || p.isPrivate) {
        continue;
      }
      const group = id(p.groupId || p.group_id);
      const user = id(p.target_user_id || p.subject_user_id || p.userId || p.user_id);
      if (!group || !user || seen.has(`${group}:${user}`)) {
        continue;
      }
      seen.add(`${group}:${user}`);
      rows.push(status(group, user));
    }
    for (const group of groups) {
      rows.push(status(group, '0'));
      const additional = Object.values(records)
        .filter(
          (r) =>
            r.groupId === group &&
            r.userId !== '0' &&
            r.mutedUntil > 0 &&
            !seen.has(`${group}:${r.userId}`)
        )
        .sort((a, b) => b.observedAt - a.observedAt)
        .slice(0, 20);
      for (const r of additional) {
        seen.add(`${group}:${r.userId}`);
        rows.push(status(group, r.userId));
      }
    }
    return rows.length ? `${language.contract}\n${JSON.stringify(rows)}` : '';
  }
  return { observe, status, receive, refresh, context };
}
let active;
const moderationState = Object.fromEntries(
  ['observe', 'status', 'receive', 'refresh', 'context'].map((name) => [
    name,
    (...args) => {
      if (!active) {
        active = createModerationState({
          filePath: path.resolve(__dirname, '../../../moderation-state.json'),
          publish: (...params) => require('../../client/redis').redisClient.publish(...params),
        });
      }
      return active[name](...args);
    },
  ])
);
function initModerationState(redisClient) {
  redisClient.subscribe(STATE, (packet) => moderationState.observe(packet));
  redisClient.subscribe(RESPONSE, (packet) => moderationState.receive(packet));
}
module.exports = {
  createModerationState,
  moderationState,
  initModerationState,
  REQUEST,
  RESPONSE,
  STATE,
};
