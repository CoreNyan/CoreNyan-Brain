'use strict';
const { randomUUID, createHash } = require('node:crypto');
const TYPES = new Set(['message', 'silence', 'business-alert', 'task-completed', 'periodic']);
const STATES = new Set([
  'pending',
  'deciding',
  'sending',
  'done',
  'cancelled',
  'skipped',
  'failed',
  'unknown',
]);
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Brain is the only writer. This ledger lives in the existing CHAT database;
// it stores execution facts, not another copy of conversations or memories.
function createEventStore(db, { now = Date.now } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_events(id TEXT PRIMARY KEY,source TEXT NOT NULL,source_id TEXT NOT NULL,type TEXT NOT NULL,owner TEXT NOT NULL,thread TEXT NOT NULL,privacy TEXT NOT NULL,created INTEGER NOT NULL,due INTEGER NOT NULL,status TEXT NOT NULL,context TEXT NOT NULL,payload TEXT NOT NULL,fingerprint TEXT NOT NULL,result TEXT,UNIQUE(source,source_id));
 CREATE INDEX IF NOT EXISTS agent_due ON agent_events(source,status,due);
 CREATE INDEX IF NOT EXISTS agent_owner ON agent_events(owner,thread,created);
 CREATE TABLE IF NOT EXISTS agent_effects(id TEXT PRIMARY KEY,event TEXT NOT NULL REFERENCES agent_events(id),name TEXT NOT NULL,fingerprint TEXT NOT NULL,read_only INTEGER NOT NULL,status TEXT NOT NULL,result TEXT,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS agent_effect_event ON agent_effects(event,status);
 CREATE TABLE IF NOT EXISTS agent_migrations(id TEXT PRIMARY KEY);`);
  const decode = (r) =>
    r
      ? {
          ...r,
          context: JSON.parse(r.context),
          payload: JSON.parse(r.payload),
          result: r.result ? JSON.parse(r.result) : null,
        }
      : null;
  function enqueue({
    id = randomUUID(),
    source,
    sourceId,
    type,
    context,
    payload = {},
    due = now(),
    status = 'pending',
    created = now(),
  }) {
    if (!TYPES.has(type) || !STATES.has(status) || !source || !sourceId || !Number.isFinite(due)) {
      throw Error('INVALID_AGENT_EVENT');
    }
    const c = context || {};
    const owner = ['telegram', 'bilibili'].includes(c.platform)
      ? require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').owner(c)
      : String(c.accountId || c.userId || '');
    const thread = String(c.threadId || c.convKey || '');
    if (
      !owner ||
      !thread ||
      !['chat', 'qq', 'mc', 'telegram', 'bilibili'].includes(c.platform) ||
      (c.platform === 'chat' && c.authenticated !== true)
    ) {
      throw Error('INVALID_EVENT_CONTEXT');
    }
    if (['telegram', 'bilibili'].includes(c.platform)) {
      require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').validate(c);
    }
    const privacy = c.platform === 'chat' || c.isPrivate ? 'private' : 'group';
    const fingerprint = sha([type, owner, thread, privacy, payload]);
    const previous = db
      .prepare('SELECT * FROM agent_events WHERE source=? AND source_id=?')
      .get(source, String(sourceId));
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw Error('EVENT_ID_CONFLICT');
      }
      return { ...decode(previous), duplicate: true };
    }
    // Explicit context allowlist; never persist session cookies, tokens or credentials.
    const contextValue = JSON.stringify(
      Object.fromEntries(
        [
          'platform',
          'accountId',
          'threadId',
          'convKey',
          'userId',
          'groupId',
          'isPrivate',
          'authenticated',
          'username',
          'nickname',
          'role',
          'linkedQQ',
          'transportAccountId',
          'conversationId',
          'topicId',
          'replyToId',
        ]
          .filter((k) => c[k] !== undefined)
          .map((k) => [k, c[k]])
      )
    );
    const body = JSON.stringify(payload);
    if (body.length > 262144) {
      throw Error('EVENT_TOO_LARGE');
    }
    db.prepare('INSERT INTO agent_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)').run(
      id,
      source,
      String(sourceId),
      type,
      owner,
      thread,
      privacy,
      created,
      due,
      status,
      contextValue,
      body,
      fingerprint
    );
    return get(id);
  }
  function get(id) {
    return decode(db.prepare('SELECT * FROM agent_events WHERE id=?').get(id));
  }
  function transition(id, from, to, result) {
    if (!STATES.has(to)) {
      throw Error('INVALID_EVENT_STATUS');
    }
    return (
      db
        .prepare('UPDATE agent_events SET status=?,result=? WHERE id=? AND status=?')
        .run(to, result === undefined ? null : JSON.stringify(result), id, from).changes === 1
    );
  }
  function cancel({ owner, thread, source }) {
    return db
      .prepare(
        "UPDATE agent_events SET status='cancelled' WHERE owner=? AND (? IS NULL OR thread=?) AND (? IS NULL OR source=?) AND status IN ('pending','deciding')"
      )
      .run(String(owner), thread ?? null, thread ?? null, source ?? null, source ?? null).changes;
  }
  function recover(source) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        "UPDATE agent_events SET status='unknown' WHERE source=? AND status='sending'"
      ).run(source);
      db.prepare(
        "UPDATE agent_events SET status='pending' WHERE source=? AND status='deciding'"
      ).run(source);
      db.prepare(
        "UPDATE agent_effects SET status='unknown' WHERE status='reserved' AND read_only=0 AND event IN (SELECT id FROM agent_events WHERE source=?)"
      ).run(source);
      db.prepare(
        "UPDATE agent_effects SET status='interrupted' WHERE status='reserved' AND read_only=1 AND event IN (SELECT id FROM agent_events WHERE source=?)"
      ).run(source);
      db.prepare(
        "UPDATE agent_events SET status='unknown' WHERE source=? AND status IN ('pending','deciding') AND id IN (SELECT event FROM agent_effects WHERE read_only=0 AND status IN ('reserved','unknown','unconfirmed'))"
      ).run(source);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  function journal(event) {
    if (!get(event)) {
      throw Error('EVENT_NOT_FOUND');
    }
    return {
      async read(call, execute) {
        const contract = require('./tool-contract.cjs');
        const full = contract.create(call.name, call.args, call.id);
        if (
          require(require('../../shared.cjs').ROOT + '/tool-registry.json')[full.name]?.readOnly !==
          true
        ) {
          throw Error('JOURNAL_READ_ONLY_REQUIRED');
        }
        Object.assign(call, full);
        this.reserve(full);
        try {
          const value = await execute(full);
          this.record(full, value);
          return value;
        } catch (error) {
          this.interrupted(full);
          throw error;
        }
      },
      reserve(call) {
        const readOnly =
          call.name === 'describe_tools' ||
          (require('./tool-contract.cjs').available([call.name]).length &&
            require(require('../../shared.cjs').ROOT + '/tool-registry.json')[call.name]
              ?.readOnly === true);
        const fingerprint = sha([call.name, call.args]);
        const prior = db.prepare('SELECT * FROM agent_effects WHERE id=?').get(call.id);
        if (prior) {
          if (prior.event !== event || prior.fingerprint !== fingerprint) {
            throw Error('TOOL_CALL_ID_CONFLICT');
          }
          if (prior.status === 'confirmed') {
            return { cached: true, value: JSON.parse(prior.result) };
          }
          throw Error('TOOL_RESULT_UNKNOWN');
        }
        if (
          !readOnly &&
          db
            .prepare(
              "SELECT 1 FROM agent_effects WHERE event=? AND read_only=0 AND status IN ('reserved','unknown') LIMIT 1"
            )
            .get(event)
        ) {
          throw Error('PRIOR_TOOL_OUTCOME_UNKNOWN_NO_RETRY');
        }
        db.prepare('INSERT INTO agent_effects VALUES(?,?,?,?,?,?,NULL,?)').run(
          call.id,
          event,
          call.name,
          fingerprint,
          readOnly ? 1 : 0,
          'reserved',
          now()
        );
        return { cached: false };
      },
      record(call, value) {
        const r = require('./tool-contract.cjs').result(call, value);
        db.prepare('UPDATE agent_effects SET status=?,result=? WHERE id=? AND event=?').run(
          r.status,
          JSON.stringify(value ?? null),
          call.id,
          event
        );
        // Reconcile only a declared status tool, the same task ID and the same event.
        // A known running job is distinct from an unknown network/write outcome.
        const registry = require(require('../../shared.cjs').ROOT + '/tool-registry.json');
        const link = registry[call.name]?.resolves;
        const data = r.data;
        if (
          link &&
          data?.ok === true &&
          typeof data[link.idKey] === 'string' &&
          ['completed', 'failed', 'cancelled'].includes(data.status)
        ) {
          for (const old of db
            .prepare(
              "SELECT id,name,result FROM agent_effects WHERE event=? AND status='unconfirmed' AND result IS NOT NULL"
            )
            .all(event)) {
            if (!link.tools.includes(old.name)) {
              continue;
            }
            const prior = JSON.parse(old.result);
            if (
              prior?.ok !== true ||
              prior[link.idKey] !== data[link.idKey] ||
              !['running', 'queued', 'in_progress'].includes(prior.status)
            ) {
              continue;
            }
            db.prepare('UPDATE agent_effects SET status=?,result=? WHERE id=? AND event=?').run(
              data.status === 'completed' ? 'confirmed' : 'failed',
              JSON.stringify({ ...prior, ...data, resolvedBy: call.id }),
              old.id,
              event
            );
          }
        }
        return r;
      },
      interrupted(call) {
        db.prepare(
          "UPDATE agent_effects SET status=CASE WHEN read_only=1 THEN 'interrupted' ELSE 'unknown' END WHERE id=? AND event=? AND status='reserved'"
        ).run(call.id, event);
      },
      receipts() {
        return db
          .prepare(
            'SELECT id,name,status,read_only,created FROM agent_effects WHERE event=? ORDER BY created'
          )
          .all(event);
      },
      evidence() {
        return db
          .prepare(
            'SELECT id,name,status,read_only,created,result FROM agent_effects WHERE event=? AND result IS NOT NULL ORDER BY created'
          )
          .all(event)
          .map((r) => ({ ...r, result: JSON.parse(r.result) }));
      },
    };
  }
  function migrateFollowups() {
    const marker = 'followups-v1';
    if (db.prepare('SELECT 1 FROM agent_migrations WHERE id=?').get(marker)) {
      return;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_followups'"
          )
          .get()
      ) {
        for (const row of db.prepare('SELECT * FROM conversation_followups').all()) {
          const status = row.status === 'sent' ? 'done' : row.status;
          const migrated = enqueue({
            id: row.id,
            source: 'followup',
            sourceId: row.id,
            type: 'silence',
            context: JSON.parse(row.context),
            payload: { anchor: row.anchor, kind: row.kind, reason: row.reason },
            created: row.created,
            due: row.due,
            status,
          });
          // An explicit source rollback clears the migration marker after exporting
          // this queue to the legacy table. Re-upgrade then imports its newer states.
          if (migrated.duplicate) {
            db.prepare('UPDATE agent_events SET status=? WHERE id=?').run(status, row.id);
          }
        }
      }
      db.prepare('INSERT INTO agent_migrations VALUES(?)').run(marker);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return {
    enqueue,
    get,
    transition,
    cancel,
    recover,
    journal,
    migrateFollowups,
    due(source, limit = 4) {
      return db
        .prepare(
          "SELECT * FROM agent_events WHERE source=? AND status='pending' AND due<=? ORDER BY due LIMIT ?"
        )
        .all(source, now(), limit)
        .map(decode);
    },
    activeCount(source, owner, since) {
      return db
        .prepare(
          "SELECT count(*) n FROM agent_events WHERE source=? AND owner=? AND created>? AND status IN ('pending','deciding','sending','done','unknown')"
        )
        .get(source, String(owner), since).n;
    },
  };
}
module.exports = { createEventStore };
