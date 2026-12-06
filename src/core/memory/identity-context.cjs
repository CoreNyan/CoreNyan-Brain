'use strict';
const fs = require('node:fs');
const path = require('node:path');
const LIMIT = 32;
const TTL = 48 * 60 * 60 * 1000;
const MAX_TEXT = 22000;
function resolve(context, profiles) {
  if (!context?.isPrivate) {
    return null;
  }
  if (context.platform === 'chat') {
    if (context.authenticated !== true) {
      return null;
    }
    const matches = profiles.filter((p) => (p.chatAccountIds || []).includes(context.accountId));
    if (matches.length > 1) {
      return null;
    }
    const p = matches[0];
    if (!/^[a-f0-9-]{36}$/i.test(String(context.accountId || ''))) {
      return null;
    }
    const qqMatches = context.linkedQQ
      ? profiles.filter((p) =>
          (p.identities?.qq || []).map(String).includes(String(context.linkedQQ))
        )
      : [];
    const linked = p && qqMatches.length === 1 && qqMatches[0] === p;
    return { accounts: [context.accountId], qq: linked ? String(context.linkedQQ) : null };
  }
  if (context.platform === 'qq') {
    const matches = profiles.filter((p) =>
      (p.identities?.qq || []).map(String).includes(String(context.userId))
    );
    if (matches.length !== 1) {
      return null;
    }
    const p = matches[0];
    return {
      accounts: (p.chatAccountIds || []).filter(
        (id) => profiles.filter((p) => (p.chatAccountIds || []).includes(id)).length === 1
      ),
      qq: String(context.userId),
    };
  }
  return null;
}
function read(
  context,
  {
    profiles,
    root = path.resolve(__dirname, '../../..'),
    now = Date.now(),
    includeCurrent = false,
  } = {}
) {
  const ext = require(require('../../shared.cjs').ROOT + '/channel-contract.cjs');
  if (ext.extensions.has(context?.platform) && context.isPrivate) {
    return channelRows(context, root);
  }
  const identity = resolve(context, profiles || require('../affection').listProfiles());
  if (!identity) {
    return [];
  }
  const { DatabaseSync } = require('node:sqlite');
  const rows = [];
  const since = now - TTL;
  function query(file, sql, args, platform) {
    if (!fs.existsSync(file)) {
      return;
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const hasTasks =
        platform === 'CHAT 私聊' &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='chat_task_state'").get();
      for (const row of db.prepare(sql).all(...args)) {
        if (hasTasks && row.role === 'user') {
          const record = db
            .prepare('SELECT value FROM chat_task_state WHERE message=? AND input=?')
            .get(row.id, row.text);
          if (record) {
            try {
              const state = JSON.parse(record.value);
              row.task = {
                outcome: state.outcome || null,
                tools: (state.history || [])
                  .filter((h) => h.role === 'assistant')
                  .map((h) => /\[TOOL:\s*(\w+)/.exec(h.content)?.[1])
                  .filter(Boolean)
                  .slice(-16),
                files: state.files || {},
              };
            } catch {}
          }
        }
        rows.push({
          ...row,
          platform,
          source: {
            store: platform === 'CHAT 私聊' ? 'chat.sqlite' : 'chat_history.db',
            id: row.id ?? null,
            thread: row.thread || context.convKey || 'qq_priv_' + identity.qq,
            kind: 'message',
            privacy: 'private',
          },
        });
      }
    } finally {
      db.close();
    }
  }
  if (identity.qq && (context.platform === 'chat' || includeCurrent)) {
    query(
      path.join(root, 'chat_history.db'),
      "SELECT id,role,content AS text,created_at AS at FROM conversation_history WHERE channel_key=? AND context_kind='chat' AND created_at>=? ORDER BY id DESC LIMIT ?",
      ['qq_priv_' + identity.qq, since, LIMIT],
      'QQ 私聊'
    );
  }
  if (context.platform === 'qq' || includeCurrent) {
    for (const account of identity.accounts) {
      query(
        path.join(root, 'data/chat.sqlite'),
        "SELECT m.id,m.role,m.text,m.files,m.status,m.thread,t.title,m.created AS at FROM messages m JOIN threads t ON t.id=m.thread WHERE t.owner=? AND m.status IN ('done','running','failed','interrupted','stopped') AND m.role IN ('user','assistant') AND m.created>=? ORDER BY m.created DESC LIMIT ?",
        [account, since, LIMIT],
        'CHAT 私聊'
      );
    }
  }
  const selected = [];
  let budget = MAX_TEXT;
  for (const r of rows.sort((a, b) => b.at - a.at)) {
    if (selected.length >= LIMIT || budget < 300) {
      break;
    }
    let files = [];
    try {
      files = JSON.parse(r.files || '[]').map((f) => ({ id: f.id, name: f.name, mime: f.mime }));
    } catch {}
    const row = {
      ...r,
      text: String(r.text).slice(0, Math.min(2400, budget - 250)),
      files,
      at: Number(r.at),
      time: new Date(Number(r.at)).toISOString(),
    };
    const size = JSON.stringify(row).length;
    if (size > budget) {
      continue;
    }
    budget -= size;
    selected.push(row);
  }
  return selected.reverse();
}
function notes(context, { profiles, root = path.resolve(__dirname, '../../..') } = {}) {
  const identity = resolve(context, profiles || require('../affection').listProfiles());
  const owners = [...(identity?.accounts || [])];
  const channel = require(require('../../shared.cjs').ROOT + '/channel-contract.cjs');
  if (channel.extensions.has(context?.platform) && context.isPrivate) {
    owners.push(channel.owner(context));
  }
  const qq =
    identity?.qq ||
    (context?.platform === 'qq' &&
    context.isPrivate &&
    /^\d{5,12}$/.test(String(context.userId || ''))
      ? String(context.userId)
      : null);
  if (qq) {
    owners.push('qq:' + qq);
  }
  if (!owners.length) {
    return '';
  }
  const file = path.join(root, 'data/chat.sqlite');
  if (!fs.existsSync(file)) {
    return '';
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='notes'").get()) {
      return '';
    }
    return [...new Set(owners)]
      .map((id) => db.prepare('SELECT content FROM notes WHERE owner=?').get(id)?.content || '')
      .filter(Boolean)
      .join('\n')
      .slice(-16000);
  } finally {
    db.close();
  }
}
function withoutLocalHistory(rows, c, historyMessageIds = []) {
  if (c?.platform !== 'chat' || !c.threadId) {
    return rows;
  }
  const present = new Set(historyMessageIds);
  return rows.flatMap((row) => {
    if (row.source?.store !== 'chat.sqlite' || row.thread !== c.threadId || !present.has(row.id)) {
      return [row];
    }
    return row.task || row.files?.length ? [{ ...row, text: '' }] : [];
  });
}
function context(c, { social = false, query = '', historyMessageIds } = {}) {
  try {
    const facts = require('../agent/turn-context.cjs').current();
    const matches =
      facts &&
      facts.conversation.platform === c?.platform &&
      facts.actor.id === String(c?.platform === 'chat' ? c.accountId : c?.userId || '') &&
      facts.conversation.privacy === 'private' &&
      c?.isPrivate;
    let rows = matches ? facts.history.timeline : read(c, { includeCurrent: true });
    const privateNotes = matches ? facts.history.notes : notes(c);
    if (matches) {
      const currentInput = new Set(facts.input.map((m) => m.id).filter(Boolean));
      rows = rows.filter(
        (r) =>
          !(
            r.source?.store === 'chat.sqlite' &&
            c.platform === 'chat' &&
            r.thread === c.threadId &&
            currentInput.has(r.id)
          )
      );
    }
    rows = withoutLocalHistory(
      rows,
      c,
      historyMessageIds ?? (matches ? facts.history.presentedIds : [])
    );
    if (social) {
      const present = new Set(
        matches ? facts.history.channel.map((m) => m.id).filter(Boolean) : []
      );
      rows = rows.filter((r) => !present.has(r.id));
      const related = require('./context-provider.cjs').select(rows, query, 6);
      rows = [
        ...new Map(
          [...related, ...rows.slice(-4)].map((r) => [
            JSON.stringify([r.source?.store, r.id, r.at]),
            r,
          ])
        ).values(),
      ].sort((a, b) => a.at - b.at);
    }
    const noteContext = privateNotes
      ? require('../prompt/templates.cjs').render('context/private-notes-label.txt') + privateNotes
      : '';
    return (
      noteContext +
      (rows.length
        ? require('../prompt/templates.cjs').catalog('memory-context').timeline +
          require('../prompt/templates.cjs').render('context/private-timeline-label.txt') +
          JSON.stringify(rows)
        : '')
    );
  } catch (e) {
    require('../../utils/logger').log(
      '[MEMORY] cross-channel context unavailable: ' + (e.code || e.name)
    );
    return '';
  }
}
function search(context, query, { profiles, root = path.resolve(__dirname, '../../..') } = {}) {
  const ext = require(require('../../shared.cjs').ROOT + '/channel-contract.cjs');
  if (ext.extensions.has(context?.platform) && context.isPrivate) {
    return channelRows(context, root);
  }
  const identity = resolve(context, profiles || require('../affection').listProfiles());
  if (!identity) {
    return [];
  }
  const phrases =
    String(query || '')
      .toLowerCase()
      .match(/[a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  const terms = [
    ...new Set(
      phrases.flatMap((w) =>
        /^[\u4e00-\u9fff]+$/.test(w) && w.length > 5
          ? [w, ...Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2))]
          : [w]
      )
    ),
  ].slice(0, 12);
  if (!terms.length) {
    return [];
  }
  const { DatabaseSync } = require('node:sqlite');
  const rows = [];
  function run(file, sql, args, platform) {
    if (!fs.existsSync(file)) {
      return;
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      for (const r of db.prepare(sql).all(...args)) {
        rows.push({
          ...r,
          at: Number(r.at),
          platform,
          source: {
            store: platform === 'CHAT 私聊' ? 'chat.sqlite' : 'chat_history.db',
            id: r.id,
            thread: r.thread,
            kind: 'message',
            privacy: 'private',
          },
          text: String(r.text).slice(0, 2400),
        });
      }
    } finally {
      db.close();
    }
  }
  const match = (field) => terms.map(() => `instr(lower(${field}),?)>0`).join(' OR ');
  if (identity.qq) {
    run(
      path.join(root, 'chat_history.db'),
      `SELECT id,role,content text,created_at at,channel_key thread FROM conversation_history WHERE channel_key=? AND context_kind='chat' AND (${match('content')}) ORDER BY id DESC LIMIT 64`,
      ['qq_priv_' + identity.qq, ...terms],
      'QQ 私聊'
    );
  }
  for (const account of identity.accounts) {
    run(
      path.join(root, 'data/chat.sqlite'),
      `SELECT m.id,m.role,m.text,m.created at,m.thread,m.status FROM messages m JOIN threads t ON t.id=m.thread WHERE t.owner=? AND m.role IN ('user','assistant') AND m.status IN ('done','failed','interrupted','stopped') AND (${match('m.text')}) ORDER BY m.created DESC LIMIT 64`,
      [account, ...terms],
      'CHAT 私聊'
    );
  }
  return rows.sort((a, b) => a.at - b.at);
}
function channelRows(c, root) {
  const contract = require(require('../../shared.cjs').ROOT + '/channel-contract.cjs');
  contract.validate(c);
  const file = path.join(root, 'data/chat.sqlite');
  if (!fs.existsSync(file)) {
    return [];
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='channel_messages'").get()) {
      return [];
    }
    return db
      .prepare(
        'SELECT id,role,text,files,created at,status,scope thread FROM channel_messages WHERE scope=? ORDER BY created DESC LIMIT 64'
      )
      .all(contract.key(c))
      .reverse()
      .map((r) => ({
        ...r,
        files: JSON.parse(r.files),
        platform: c.platform,
        source: {
          store: 'chat.sqlite/channel_messages',
          id: r.id,
          thread: r.thread,
          privacy: 'private',
        },
      }));
  } finally {
    db.close();
  }
}
module.exports = { resolve, read, notes, context, search, withoutLocalHistory };
