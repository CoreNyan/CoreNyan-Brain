'use strict';
// QQ private memory uses the existing Brain notes table, never the public vault.
function append(
  context,
  title,
  content,
  { file = require('node:path').resolve(__dirname, '../../../data/chat.sqlite') } = {}
) {
  const extension = require(require('../../shared.cjs').ROOT + '/channel-contract.cjs');
  if (
    !context.isPrivate ||
    !(
      (context.platform === 'qq' && /^\d{5,12}$/.test(String(context.userId || ''))) ||
      (extension.extensions.has(context.platform) && extension.validate(context))
    )
  ) {
    throw Error('PRIVATE_MEMORY_CONTEXT_REQUIRED');
  }
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 120 ||
    typeof content !== 'string' ||
    !content.trim() ||
    content.length > 6000
  ) {
    throw Error('INVALID_MEMORY');
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(
      'PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS notes(owner TEXT PRIMARY KEY,content TEXT NOT NULL);'
    );
    const line = '\n' + new Date().toISOString() + ' ' + title.trim() + ': ' + content.trim();
    db.prepare(
      'INSERT INTO notes(owner,content) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET content=substr(notes.content||excluded.content,-32000)'
    ).run(context.platform + ':' + context.userId, line);
    return { ok: true, action: 'record_memory', scope: 'private' };
  } finally {
    db.close();
  }
}
module.exports = { append };
