'use strict';
const { CHAT, uuid } = require(require('../shared.cjs').ROOT + '/chat-contract.cjs');
const BUSY = new Set(['queued', 'running']);
function retryMode(m) {
  return m.effect_state !== 'safe' || /UNKNOWN|DELIVERY_IN_PROGRESS/.test(m.error || '')
    ? 'reply-only'
    : 'normal';
}
function initialize(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(messages)')
      .all()
      .map((c) => c.name)
  );
  for (const [name, type] of Object.entries({
    revision: 'INTEGER NOT NULL DEFAULT 1',
    edited: 'INTEGER NOT NULL DEFAULT 0',
    attempt: 'INTEGER NOT NULL DEFAULT 0',
    effect_state: "TEXT NOT NULL DEFAULT 'legacy'",
  })) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec(
    `CREATE TABLE IF NOT EXISTS message_versions(message TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,revision INTEGER NOT NULL,text TEXT NOT NULL,files TEXT NOT NULL,status TEXT NOT NULL,changed INTEGER NOT NULL,PRIMARY KEY(message,revision));`
  );
}
function createMessageActions({ db, thread, decode, now }) {
  function message(c, id) {
    thread(c);
    uuid(id);
    const m = db.prepare('SELECT * FROM messages WHERE id=? AND thread=?').get(id, c.threadId);
    if (!m) {
      throw Error('CHAT_MESSAGE_NOT_FOUND');
    }
    return m;
  }
  function validate(c, a) {
    const m = message(c, a.messageId);
    if (m.role !== 'user') {
      throw Error('CHAT_MESSAGE_EDIT_DENIED');
    }
    if (a.revision !== m.revision) {
      throw Error('CHAT_MESSAGE_VERSION_CONFLICT');
    }
    if (m.status === 'withdrawn') {
      throw Error('CHAT_MESSAGE_WITHDRAWN');
    }
    return m;
  }
  function mutate(c, a, action) {
    const m = validate(c, a);
    if (
      action === 'edit' &&
      (typeof a.text !== 'string' ||
        a.text.length > CHAT.maxText ||
        (!a.text.trim() && !JSON.parse(m.files).length))
    ) {
      throw Error('EMPTY_CHAT_MESSAGE');
    }
    if (
      action === 'retry' &&
      (BUSY.has(m.status) ||
        db
          .prepare(
            "SELECT id FROM messages WHERE thread=? AND status IN ('queued','running') LIMIT 1"
          )
          .get(c.threadId))
    ) {
      throw Error('CHAT_BUSY');
    }
    if (action === 'retry' && m.text.trim().startsWith('/')) {
      throw Error('CHAT_COMMAND_RETRY_UNSUPPORTED');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (action === 'retry') {
        db.prepare(
          "UPDATE messages SET status='queued',error='',attempt=attempt+1,revision=revision+1,effect_state=? WHERE id=?"
        ).run(retryMode(m) === 'reply-only' ? 'restricted' : 'safe', m.id);
      } else {
        db.prepare('INSERT INTO message_versions VALUES(?,?,?,?,?,?)').run(
          m.id,
          m.revision,
          m.text,
          m.files,
          m.status,
          now()
        );
        db.prepare(
          'UPDATE messages SET text=?,status=?,error=?,edited=?,revision=revision+1 WHERE id=?'
        ).run(
          action === 'edit' ? a.text : m.text,
          action === 'withdraw' ? 'withdrawn' : BUSY.has(m.status) ? 'stopped' : m.status,
          action === 'withdraw' || BUSY.has(m.status) ? '' : m.error,
          now(),
          m.id
        );
      }
      db.prepare('UPDATE threads SET updated=? WHERE id=?').run(now(), c.threadId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return decode(message(c, m.id));
  }
  function markEffects(c, ids) {
    thread(c);
    for (const id of ids) {
      db.prepare("UPDATE messages SET effect_state='effects' WHERE id=? AND thread=?").run(
        id,
        c.threadId
      );
    }
  }
  return { message, mutate, markEffects };
}
module.exports = { initialize, createMessageActions, retryMode };
