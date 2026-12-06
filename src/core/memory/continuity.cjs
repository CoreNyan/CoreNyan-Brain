'use strict';
// Internal recollection material. Only the model-selected paraphrase leaves this module.
// Sources remain in their original stores; this creates no identity or permission link.
const { createHash } = require('node:crypto');
const actor = (platform, id, bot = '') =>
  createHash('sha256')
    .update(JSON.stringify([platform, String(bot), String(id)]))
    .digest('hex');
function material(db, c, cards, { now = Date.now(), query = '' } = {}) {
  const byActor = new Map(cards.map((card, index) => [card.actor, index]));
  const rows = [];
  byActor.set(
    actor(c.platform, c.platform === 'chat' ? c.accountId : c.userId, c.transportAccountId || ''),
    -1
  );
  const exists = (name) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const since = now - 48 * 60 * 60 * 1000;
  // CHAT already injects its same-account window timeline. Do not re-summarize it
  // here: it competes with the genuinely cross-platform exchanges we need to recall.
  if (c.platform !== 'chat' && exists('messages') && exists('threads')) {
    for (const r of db
      .prepare(
        "SELECT m.id,m.thread,m.role,m.text,m.created at,t.owner FROM messages m JOIN threads t ON t.id=m.thread WHERE m.created>=? AND m.created<=? AND m.role IN ('user','assistant') AND m.status IN ('done','running') ORDER BY m.created DESC LIMIT 256"
      )
      .all(since, now)) {
      const candidate = byActor.get(actor('chat', r.owner));
      if (candidate === undefined) {
        continue;
      }
      rows.push({
        candidate,
        sourceKey: 'chat:' + r.thread,
        privacy: 'private',
        platform: 'chat',
        id: r.id,
        role: r.role,
        text: r.text,
        at: r.at,
      });
    }
  }
  if (exists('channel_messages')) {
    for (const r of db
      .prepare(
        "SELECT id,scope,context,role,text,created at FROM channel_messages WHERE created>=? AND created<=? AND role IN ('user','assistant') AND status IN ('done','observed','running') ORDER BY created DESC LIMIT 256"
      )
      .all(since, now)) {
      if (r.scope === c.convKey) {
        continue;
      }
      let source;
      try {
        source = JSON.parse(r.context);
      } catch {
        continue;
      }
      const candidate = byActor.get(
        actor(source.platform, source.userId, source.transportAccountId || '')
      );
      if (candidate === undefined) {
        continue;
      }
      rows.push({
        candidate,
        sourceKey: r.scope,
        privacy: source.isPrivate ? 'private' : 'group',
        platform: source.platform,
        id: r.id,
        role: r.role,
        text: r.text,
        at: r.at,
      });
    }
  }
  // Actual generated artifacts remain discoverable even if the adapter only recorded text.
  if (exists('agent_effects') && exists('agent_events')) {
    for (const r of db
      .prepare(
        "SELECT f.id,f.name,f.status,f.result,f.created at,e.context,e.thread FROM agent_effects f JOIN agent_events e ON e.id=f.event WHERE f.created>=? AND f.created<=? AND f.name IN ('draw_image','generate_video','edit_animation','send_file') AND f.result IS NOT NULL ORDER BY f.created DESC LIMIT 128"
      )
      .all(since, now)) {
      let source;
      try {
        source = JSON.parse(r.context);
      } catch {
        continue;
      }
      if (
        source.convKey === c.convKey ||
        (source.platform === 'chat' && source.threadId === c.threadId)
      ) {
        continue;
      }
      const candidate = byActor.get(
        actor(
          source.platform,
          source.platform === 'chat' ? source.accountId : source.userId,
          source.transportAccountId || ''
        )
      );
      if (candidate === undefined) {
        continue;
      }
      const fact = require('./experience-evidence.cjs').facts([{ ...r, created: r.at }])[0];
      if (!fact?.file) {
        continue;
      }
      rows.push({
        candidate,
        sourceKey: r.thread,
        privacy: source.isPrivate || source.platform === 'chat' ? 'private' : 'group',
        platform: source.platform,
        id: r.id,
        role: 'tool',
        text: JSON.stringify(fact),
        at: r.at,
      });
    }
  }
  const tokens = [
    ...new Set(
      [
        ...new Intl.Segmenter('zh', { granularity: 'word' }).segment(
          String(query).normalize('NFKC').toLowerCase()
        ),
      ]
        .filter(
          (p) =>
            p.isWordLike &&
            !/^(?:我|你|他|她|的|了|是|在|吗|什么|刚才|记得|还|过|就|都|和|有)$/.test(p.segment)
        )
        .map((p) => p.segment)
    ),
  ];
  const score = (r) =>
    tokens.reduce((n, w) => n + (String(r.text).toLowerCase().includes(w) ? 1 : 0), 0);
  const newest = rows.sort((a, b) => b.at - a.at);
  const recentCounts = new Map();
  const recent = newest.filter((r) => {
    const n = recentCounts.get(r.candidate) || 0;
    recentCounts.set(r.candidate, n + 1);
    return n < 10;
  });
  const ranked = [
    ...new Set([
      ...recent,
      ...newest.filter((r) => r.role === 'tool').slice(0, 4),
      ...[...newest].sort((a, b) => score(b) - score(a) || b.at - a.at),
    ]),
  ];
  const counts = new Map();
  const selected = [];
  let budget = 14000;
  for (const r of ranked) {
    if ((counts.get(r.candidate) || 0) >= 16 || !String(r.text).trim()) {
      continue;
    }
    const text = String(r.text).slice(0, 1400);
    if (text.length > budget) {
      continue;
    }
    counts.set(r.candidate, (counts.get(r.candidate) || 0) + 1);
    budget -= text.length;
    selected.push({ ...r, text });
  }
  return selected
    .sort((a, b) => a.at - b.at)
    .map((r, index) => ({
      ...r,
      sameActor: r.candidate === -1,
      time: require('../agent/conversation-time.cjs').local(r.at),
      minutesAgo: Math.max(0, Math.round((now - r.at) / 60000)),
      index,
    }));
}
function audience(c) {
  if (c.platform === 'chat' || c.isPrivate === true) {
    return { kind: 'private', memberCount: 2, countIncludesAssistant: true };
  }
  const a = c.audience;
  return {
    kind: 'group',
    memberCount:
      a?.source === 'telegram-api' && Number.isInteger(a.memberCount) ? a.memberCount : null,
    countIncludesAssistant: true,
    publicUsername: a?.source === 'telegram-api' ? !!a.publicUsername : null,
    source: a?.source || 'unknown',
    checkedAt: a?.checkedAt || null,
  };
}
function released(decision, rows) {
  if (decision?.recallNeeded === false || !Array.isArray(decision?.memories)) {
    return [];
  }
  return decision.memories
    .slice(0, 4)
    .flatMap((item) => {
      if (
        !['public-safe', 'same-speaker'].includes(item?.disclosure) ||
        typeof item.summary !== 'string' ||
        !item.summary.trim() ||
        !Array.isArray(item.sources)
      ) {
        return [];
      }
      const sources = [...new Set(item.sources)].map((i) => (Number.isInteger(i) ? rows[i] : null));
      if (!sources.length || sources.some((r) => !r)) {
        return [];
      }
      if (
        item.disclosure === 'same-speaker' &&
        (item.attribution !== 'speaker' ||
          sources.some(
            (r) => !r.sameActor && (decision.judgment !== 'same' || r.candidate !== decision.index)
          ))
      ) {
        return [];
      }
      const at = Math.max(...sources.map((r) => r.at));
      return [
        {
          text: item.summary.trim().slice(0, 1400),
          at,
          time: require('../agent/conversation-time.cjs').local(at),
          platform: [...new Set(sources.map((r) => r.platform))].join('/'),
          disclosure: item.disclosure,
          attribution: ['speaker', 'uncertain', 'other'].includes(item.attribution)
            ? item.attribution
            : 'uncertain',
          source: {
            kind: 'contextual-recollection',
            messages: sources.map((r) => ({ platform: r.platform, id: r.id, at: r.at })),
          },
        },
      ];
    })
    .sort((a, b) => a.at - b.at);
}
function rowTime(row) {
  if (!row) {
    return null;
  }
  if (Number.isFinite(row.at)) {
    return row.at;
  }
  if (Number.isFinite(row.created)) {
    return row.created;
  }
  const m = String(row.content || '').match(
    /\[发送时间 (\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)/
  );
  if (!m) {
    return null;
  }
  const t = Date.parse(m[1].replace(' ', 'T') + (m[1].length === 16 ? ':00' : '') + '+08:00');
  return Number.isFinite(t) ? t : null;
}
function withHistory(history, memories = []) {
  // Recollections are background, not a new speaker turn in the local exchange.
  // Keep older recollections before local dialogue; place cross-channel exchanges
  // strictly newer than stale local history right before the current turn.
  const clock = require('../agent/conversation-time.cjs');
  const lastAt = rowTime(history.at(-1));
  const older = [];
  const newer = [];
  for (const memory of [...memories].sort((a, b) => a.at - b.at)) {
    const msg = {
      role: 'user',
      content: clock.stamp(
        require('../prompt/templates.cjs').render('context/recollections.txt', {
          memories: JSON.stringify([memory]),
        }),
        memory.at
      ),
    };
    if (Number.isFinite(lastAt) && Number.isFinite(memory.at) && memory.at > lastAt) {
      newer.push(msg);
    } else {
      older.push(msg);
    }
  }
  return [...older, ...history.map((row) => ({ ...row })), ...newer];
}

module.exports = { material, audience, released, withHistory };
