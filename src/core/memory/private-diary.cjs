'use strict';
const fs = require('node:fs');
const path = require('node:path');
// SQLite is authoritative; Markdown is a rebuildable, private projection.
function createDiary(
  db,
  { directory = path.resolve(__dirname, '../../../data/private-diaries') } = {}
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS private_diary(event TEXT PRIMARY KEY,owner TEXT NOT NULL,day TEXT NOT NULL,at INTEGER NOT NULL,title TEXT NOT NULL,content TEXT NOT NULL);'
  );
  function ownerOf(c) {
    return c.isPrivate &&
      c.platform === 'chat' &&
      c.authenticated === true &&
      /^[a-f0-9-]{36}$/i.test(c.accountId || '')
      ? c.accountId
      : c.platform === 'qq' && c.isPrivate && /^\d{5,12}$/.test(c.userId || '')
        ? 'qq:' + c.userId
        : require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').extensions.has(
              c.platform
            ) && c.isPrivate
          ? require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').owner(c)
          : null;
  }
  function project(owner, day) {
    const rows = db
      .prepare('SELECT * FROM private_diary WHERE owner=? AND day=? ORDER BY at,event')
      .all(owner, day);
    const dir = path.join(directory, owner.replace(':', '-'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'daily-' + day + '.md');
    const tmp = file + '.tmp';
    fs.writeFileSync(
      tmp,
      '# ' +
        day +
        '\n\n' +
        rows
          .map(
            (r) => '## ' + r.title + '\n\n' + r.content + '\n\n<!-- event: ' + r.event + ' -->\n'
          )
          .join('\n'),
      { mode: 0o600 }
    );
    fs.renameSync(tmp, file);
    return file;
  }
  function append(event, entry) {
    const c = event.context;
    const owner = ownerOf(c);
    if (!owner || event.privacy !== 'private') {
      throw Error('PRIVATE_DIARY_CONTEXT_REQUIRED');
    }
    if (
      typeof entry.title !== 'string' ||
      !entry.title.trim() ||
      entry.title.length > 120 ||
      typeof entry.content !== 'string' ||
      !entry.content.trim() ||
      entry.content.length > 6000
    ) {
      throw Error('INVALID_DIARY');
    }
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(event.created));
    const prior = db.prepare('SELECT * FROM private_diary WHERE event=?').get(event.id);
    if (prior) {
      if (prior.owner !== owner) {
        throw Error('DIARY_EVENT_CONFLICT');
      }
      return project(owner, prior.day);
    }
    db.prepare('INSERT OR IGNORE INTO private_diary VALUES(?,?,?,?,?,?)').run(
      event.id,
      owner,
      day,
      event.created,
      entry.title,
      entry.content
    );
    return project(owner, day);
  }
  return {
    append,
    recent(c) {
      const owner = ownerOf(c);
      return owner
        ? db
            .prepare(
              'SELECT day,title,content FROM private_diary WHERE owner=? ORDER BY at DESC LIMIT 6'
            )
            .all(owner)
        : [];
    },
    rebuild() {
      for (const row of db.prepare('SELECT DISTINCT owner,day FROM private_diary').all()) {
        project(row.owner, row.day);
      }
    },
  };
}
module.exports = { createDiary };
