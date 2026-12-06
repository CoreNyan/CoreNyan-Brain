'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const MAX_ENTRIES = 80;
const MAX_LENGTH = 600;
function createStore(file, { queueFile = path.join(path.dirname(file), 'chat.sqlite') } = {}) {
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data.entries)) {
        throw Error('INVALID_THOUGHTS_STORE');
      }
      return { pending: [], handled: [], ...data };
    } catch (e) {
      if (e.code === 'ENOENT') {
        return { version: 1, entries: [], pending: [], handled: [] };
      }
      throw e;
    }
  }
  function write(data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      if (fs.existsSync(tmp)) {
        fs.unlinkSync(tmp);
      }
    }
  }
  function list() {
    return read().entries;
  }
  // Pending experiences may contain private dialogue. Keep them in Brain's private
  // database, never in the dashboard's readable JSON projection.
  function queue(fn) {
    fs.mkdirSync(path.dirname(queueFile), { recursive: true });
    const db = new (require('node:sqlite').DatabaseSync)(queueFile);
    try {
      db.exec(
        'PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS thought_events(id TEXT PRIMARY KEY,event TEXT NOT NULL,context TEXT NOT NULL,status TEXT NOT NULL);'
      );
      const legacy = read();
      if (legacy.pending.length || legacy.handled.length) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const row of legacy.pending) {
            db.prepare("INSERT OR IGNORE INTO thought_events VALUES(?,?,?,'pending')").run(
              row.id,
              JSON.stringify(row.event),
              JSON.stringify(row.context)
            );
          }
          for (const id of legacy.handled) {
            db.prepare("INSERT OR REPLACE INTO thought_events VALUES(?,'{}','{}','done')").run(id);
          }
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
        write({ version: 1, entries: legacy.entries });
      }
      return fn(db);
    } finally {
      db.close();
    }
  }
  function enqueue(event, context) {
    const id = event.id || randomUUID();
    const c = Object.fromEntries(
      ['platform', 'convKey', 'threadId']
        .filter((k) => context[k] !== undefined)
        .map((k) => [k, context[k]])
    );
    return queue(
      (db) =>
        db
          .prepare("INSERT OR IGNORE INTO thought_events VALUES(?,?,?,'pending')")
          .run(id, JSON.stringify({ ...event, id }), JSON.stringify(c)).changes > 0
    );
  }
  function pending() {
    return queue((db) =>
      db
        .prepare(
          "SELECT id,event,context FROM thought_events WHERE status='pending' ORDER BY rowid"
        )
        .all()
        .map((r) => ({ ...r, event: JSON.parse(r.event), context: JSON.parse(r.context) }))
    );
  }
  function settle(ids) {
    return queue((db) => {
      const update = db.prepare(
        "UPDATE thought_events SET status='done',event='{}',context='{}' WHERE id=?"
      );
      for (const id of ids) {
        update.run(id);
      }
      db.exec(
        "DELETE FROM thought_events WHERE status='done' AND id NOT IN (SELECT id FROM thought_events WHERE status='done' ORDER BY rowid DESC LIMIT 512)"
      );
    });
  }
  function append(text, c = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_LENGTH) {
      throw Error('INVALID_THOUGHT_TEXT');
    }
    const shared = require('../../shared.cjs');
    if (
      shared.safety.reason(text) ||
      /\[(?:IGNORE|TOOL|SEND)\b|<\/?(?:think|reasoning)\b/i.test(text)
    ) {
      throw Error('OUTPUT_REJECTED');
    }
    const data = read();
    const entries = data.entries;
    const source = String(c.convKey || c.threadId || '');
    if (
      c.sourceEvents?.length &&
      c.sourceEvents.every((id) => entries.some((e) => e.sourceEvents?.includes(id)))
    ) {
      return { ok: true, duplicate: true };
    }
    const last = entries.at(-1);
    if (last?.text === text.trim() && last.source === source && Date.now() - last.at < 60000) {
      return { ok: true, entry: last, duplicate: true };
    }
    const entry = {
      id: randomUUID(),
      at: Date.now(),
      text: text.trim(),
      platform: c.platform || 'unknown',
      source,
      ...(c.sourceEvents ? { sourceEvents: c.sourceEvents } : {}),
      ...(c.platforms ? { platforms: c.platforms } : {}),
    };
    entries.push(entry);
    write({ ...data, entries: entries.slice(-MAX_ENTRIES) });
    return { ok: true, entry };
  }
  return { list, append, enqueue, pending, settle };
}
const store = createStore(path.resolve(__dirname, '../../../data/recent-thoughts.json'));
module.exports = { createStore, ...store };
