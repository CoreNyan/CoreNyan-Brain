'use strict';
require('../utils/warning-policy.cjs').installWarningPolicy();
const { DatabaseSync } = require('node:sqlite');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CHAT, uuid, principal } = require(require('../shared.cjs').ROOT + '/chat-contract.cjs');
function createChatStore(file, { now = Date.now } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,folder TEXT NOT NULL DEFAULT '',position REAL NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1);
 CREATE INDEX IF NOT EXISTS chat_owner ON threads(owner,position);
 CREATE TABLE IF NOT EXISTS folders(id TEXT PRIMARY KEY,owner TEXT NOT NULL,name TEXT NOT NULL,position REAL NOT NULL);
 CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,thread TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,role TEXT NOT NULL,text TEXT NOT NULL,files TEXT NOT NULL,created INTEGER NOT NULL,status TEXT NOT NULL,fingerprint TEXT,username TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '');
 CREATE INDEX IF NOT EXISTS chat_messages ON messages(thread,created);
 CREATE INDEX IF NOT EXISTS chat_message_role ON messages(thread,role);
 CREATE TABLE IF NOT EXISTS notes(owner TEXT PRIMARY KEY,content TEXT NOT NULL DEFAULT '');`);
  require('./message-actions.cjs').initialize(db);
  const columns = db
    .prepare('PRAGMA table_info(threads)')
    .all()
    .map((c) => c.name);
  if (!columns.includes('isPrimary')) {
    db.exec('ALTER TABLE threads ADD COLUMN isPrimary INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS chat_primary_owner ON threads(owner) WHERE isPrimary=1; CREATE TABLE IF NOT EXISTS chat_sequence(id INTEGER PRIMARY KEY CHECK(id=1),value INTEGER NOT NULL); INSERT OR IGNORE INTO chat_sequence VALUES(1,0); UPDATE chat_sequence SET value=max(value,(SELECT coalesce(max(rowid),0) FROM messages)) WHERE id=1;'
  );
  function primary(c) {
    principal(c);
    let t = db.prepare('SELECT * FROM threads WHERE owner=? AND isPrimary=1').get(c.accountId);
    if (!t) {
      const time = now();
      db.prepare(
        'INSERT INTO threads(id,owner,title,position,created,updated,isPrimary) VALUES(?,?,?,?,?,?,1)'
      ).run(randomUUID(), c.accountId, CHAT.primaryTitle, -time, time, time);
      t = db.prepare('SELECT * FROM threads WHERE owner=? AND isPrimary=1').get(c.accountId);
    }
    return t;
  }
  for (const row of db.prepare('SELECT DISTINCT owner FROM threads').all()) {
    primary({ platform: 'chat', authenticated: true, accountId: row.owner });
  }
  db.prepare(
    "UPDATE messages SET status='interrupted',error='SERVICE_RESTARTED_RESULT_UNKNOWN' WHERE status='running'"
  ).run();
  const decode = (m) => ({
    ...m,
    text: m.status === 'withdrawn' ? '' : m.text,
    files: m.status === 'withdrawn' ? [] : JSON.parse(m.files),
    retryMode: require('./message-actions.cjs').retryMode(m),
  });
  function thread(c, id = c.threadId) {
    principal(c);
    uuid(id);
    const row = db.prepare('SELECT * FROM threads WHERE id=? AND owner=?').get(id, c.accountId);
    if (!row) {
      throw Error('CHAT_NOT_FOUND');
    }
    if (now() - row.updated > CHAT.draftTouchMs) {
      db.prepare(
        'UPDATE threads SET updated=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM messages WHERE thread=?)'
      ).run(now(), id, id);
    }
    return row;
  }
  function list(c, query = '') {
    principal(c);
    primary(c);
    db.prepare(
      'DELETE FROM threads WHERE owner=? AND isPrimary=0 AND updated<? AND NOT EXISTS(SELECT 1 FROM messages WHERE thread=threads.id)'
    ).run(c.accountId, now() - CHAT.emptyThreadTtlMs);
    const q = String(query).slice(0, 200);
    return {
      threads: db
        .prepare(
          `SELECT t.*,(SELECT text FROM messages WHERE thread=t.id AND status<>'withdrawn' ORDER BY created DESC,rowid DESC LIMIT 1) preview,(SELECT json_object('id',id,'sequence',rowid,'text',substr(text,1,160),'created',created) FROM messages WHERE thread=t.id AND role='assistant' ORDER BY rowid DESC LIMIT 1) lastAssistant FROM threads t WHERE owner=? AND (?='' OR instr(lower(title),lower(?))>0 OR EXISTS(SELECT 1 FROM messages m WHERE m.thread=t.id AND m.status<>'withdrawn' AND instr(lower(m.text),lower(?))>0)) ORDER BY isPrimary DESC,position,created`
        )
        .all(c.accountId, q, q, q)
        .map((row) => ({
          ...row,
          lastAssistant: row.lastAssistant ? JSON.parse(row.lastAssistant) : null,
        })),
      folders: db.prepare('SELECT * FROM folders WHERE owner=? ORDER BY position').all(c.accountId),
    };
  }
  function create(c, a = {}) {
    principal(c);
    if (list(c).threads.length >= CHAT.maxThreads) {
      throw Error('CHAT_THREAD_LIMIT');
    }
    const id = uuid(a.id || randomUUID());
    const time = now();
    db.prepare(
      'INSERT INTO threads(id,owner,title,position,created,updated) VALUES(?,?,?,?,?,?)'
    ).run(id, c.accountId, String(a.title || '新对话').slice(0, 120), -time, time, time);
    return thread(c, id);
  }
  function messages(c) {
    thread(c);
    return db
      .prepare('SELECT * FROM messages WHERE thread=? ORDER BY created,rowid')
      .all(c.threadId)
      .map(decode);
  }
  function recent(c) {
    thread(c);
    return db
      .prepare(
        'SELECT * FROM (SELECT rowid AS sequence,* FROM messages WHERE thread=? ORDER BY rowid DESC LIMIT 80) ORDER BY sequence'
      )
      .all(c.threadId)
      .map(decode);
  }
  function pending(c) {
    thread(c);
    return db
      .prepare(
        "SELECT * FROM messages WHERE thread=? AND status IN ('queued','running') ORDER BY rowid"
      )
      .all(c.threadId)
      .map(decode);
  }
  function page(c, a = {}) {
    thread(c);
    const before = Number(a.before) || Number.MAX_SAFE_INTEGER;
    const rows = db
      .prepare(
        'SELECT rowid AS sequence,* FROM messages WHERE thread=? AND rowid<? ORDER BY rowid DESC LIMIT 201'
      )
      .all(c.threadId, before);
    const hasMore = rows.length > 200;
    return { messages: rows.slice(0, 200).reverse().map(decode), hasMore };
  }
  function update(c, a) {
    const t = thread(c);
    if (a.revision !== t.revision) {
      throw Error('CHAT_VERSION_CONFLICT');
    }
    const title = String(a.title ?? t.title)
      .trim()
      .slice(0, 120);
    const folder = a.folder ?? t.folder;
    const position = a.position ?? t.position;
    if (t.isPrimary && (folder || position !== t.position)) {
      throw Error('CHAT_PRIMARY_FIXED');
    }
    if (!title || !Number.isFinite(position)) {
      throw Error('INVALID_CHAT_METADATA');
    }
    if (
      folder &&
      !db.prepare('SELECT id FROM folders WHERE owner=? AND id=?').get(c.accountId, folder)
    ) {
      throw Error('CHAT_FOLDER_NOT_FOUND');
    }
    db.prepare(
      'UPDATE threads SET title=?,folder=?,position=?,revision=revision+1 WHERE id=? AND owner=?'
    ).run(title, folder, position, t.id, c.accountId);
    return thread(c);
  }
  function append(
    c,
    {
      id = randomUUID(),
      role = 'user',
      text = '',
      files = [],
      username = '',
      status = 'queued',
      fingerprint = null,
      effect_state = 'legacy',
    }
  ) {
    thread(c);
    uuid(id);
    fingerprint ||= createHash('sha256')
      .update(JSON.stringify([role, text, files]))
      .digest('hex');
    if (
      !['user', 'assistant', 'system'].includes(role) ||
      text.length > CHAT.maxText ||
      files.length > CHAT.maxFiles
    ) {
      throw Error('CHAT_MESSAGE_LIMIT');
    }
    const previous = db.prepare('SELECT * FROM messages WHERE id=?').get(id);
    if (previous) {
      if (previous.thread !== c.threadId || previous.fingerprint !== fingerprint) {
        throw Error('CHAT_MESSAGE_ID_CONFLICT');
      }
      return { ...decode(previous), duplicate: true };
    }
    if (
      db.prepare('SELECT count(*) n FROM messages WHERE thread=?').get(c.threadId).n >=
      CHAT.maxMessages
    ) {
      throw Error('CHAT_MESSAGE_LIMIT');
    }
    const time = now();
    db.prepare(
      'INSERT INTO messages(rowid,id,thread,role,text,files,created,status,fingerprint,username,effect_state) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      db.prepare('UPDATE chat_sequence SET value=value+1 WHERE id=1 RETURNING value').get().value,
      id,
      c.threadId,
      role,
      text,
      JSON.stringify(files),
      time,
      status,
      fingerprint,
      username,
      ['safe', 'effects', 'restricted', 'legacy'].includes(effect_state) ? effect_state : 'legacy'
    );
    db.prepare('UPDATE threads SET updated=? WHERE id=?').run(time, c.threadId);
    return decode(db.prepare('SELECT * FROM messages WHERE id=?').get(id));
  }
  function receive(c, a) {
    thread(c);
    if (
      !db.prepare('SELECT id FROM messages WHERE id=? AND thread=?').get(a.id, c.threadId) &&
      db
        .prepare(
          "SELECT count(*) n FROM messages WHERE thread=? AND status IN ('queued','running')"
        )
        .get(c.threadId).n >= 24
    ) {
      throw Error('CHAT_QUEUE_FULL');
    }
    if (typeof a.text !== 'string' || (!a.text.trim() && !a.files?.length)) {
      throw Error('EMPTY_CHAT_MESSAGE');
    }
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([c.accountId, c.threadId, a.text, a.files || []]))
      .digest('hex');
    return append(c, {
      ...a,
      role: 'user',
      username: c.username,
      status: 'queued',
      fingerprint,
      effect_state: 'safe',
    });
  }
  function setStatus(c, ids, status, error = '') {
    thread(c);
    for (const id of ids) {
      db.prepare('UPDATE messages SET status=?,error=? WHERE id=? AND thread=?').run(
        status,
        error,
        id,
        c.threadId
      );
    }
  }
  function remove(c) {
    if (thread(c).isPrimary) {
      throw Error('CHAT_PRIMARY_DELETE_DENIED');
    }
    if (pending(c).length) {
      throw Error('CHAT_BUSY');
    }
    db.prepare('DELETE FROM threads WHERE id=? AND owner=?').run(c.threadId, c.accountId);
    return { ok: true };
  }
  function clear(c, a) {
    const t = thread(c);
    if (t.revision !== a.revision) {
      throw Error('CHAT_VERSION_CONFLICT');
    }
    if (pending(c).length) {
      throw Error('CHAT_BUSY');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM messages WHERE thread=?').run(c.threadId);
      db.prepare('UPDATE threads SET revision=revision+1,updated=? WHERE id=?').run(
        now(),
        c.threadId
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return thread(c);
  }
  function folder(c, a) {
    principal(c);
    if (a.action === 'create') {
      if (list(c).folders.length >= 100) {
        throw Error('CHAT_FOLDER_LIMIT');
      }
      const id = randomUUID();
      db.prepare('INSERT INTO folders VALUES(?,?,?,?)').run(
        id,
        c.accountId,
        String(a.name || '新分组').slice(0, 80),
        Date.now()
      );
      return { id };
    }
    uuid(a.id);
    if (a.action === 'delete') {
      db.prepare("UPDATE threads SET folder='',revision=revision+1 WHERE folder=? AND owner=?").run(
        a.id,
        c.accountId
      );
      db.prepare('DELETE FROM folders WHERE id=? AND owner=?').run(a.id, c.accountId);
    } else {
      db.prepare('UPDATE folders SET name=? WHERE id=? AND owner=?').run(
        String(a.name || '分组').slice(0, 80),
        a.id,
        c.accountId
      );
    }
    return { ok: true };
  }
  function note(c, content) {
    principal(c);
    if (content !== undefined) {
      db.prepare(
        'INSERT INTO notes(owner,content) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET content=excluded.content'
      ).run(c.accountId, String(content).slice(-32000));
    }
    return db.prepare('SELECT content FROM notes WHERE owner=?').get(c.accountId)?.content || '';
  }
  return {
    ...require('./message-actions.cjs').createMessageActions({ db, thread, decode, now }),
    db,
    list,
    create,
    primary,
    clear,
    thread,
    messages,
    recent,
    pending,
    page,
    update,
    append,
    receive,
    setStatus,
    remove,
    folder,
    note,
    close: () => db.close(),
  };
}
module.exports = { createChatStore };
