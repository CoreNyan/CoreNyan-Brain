'use strict';
const path = require('node:path');
const fs = require('node:fs');
function context(packet) {
  const id = String(packet.userId || packet.user_id || '');
  if (
    !/^[1-9]\d{4,15}$/.test(id) ||
    !(
      packet.isPrivate === true ||
      packet.message_type === 'private' ||
      packet.channel === 'qq_private'
    )
  ) {
    return null;
  }
  return {
    platform: 'qq',
    isPrivate: true,
    userId: id,
    nickname: packet.nickname || packet.sender?.nickname || '',
    accountId: 'qq:' + id,
    threadId: 'qq_priv_' + id,
    convKey: 'qq_priv_' + id,
  };
}
function recent(c, file = path.resolve(__dirname, '../../../chat_history.db')) {
  if (!fs.existsSync(file)) {
    return [];
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT id,role,content AS text,created_at AS created FROM (SELECT id,role,content,created_at FROM conversation_history WHERE channel_key=? AND context_kind='chat' ORDER BY id DESC LIMIT 24) ORDER BY id"
      )
      .all(c.convKey)
      .map((r) => ({ ...r, id: String(r.id) }));
  } finally {
    db.close();
  }
}
function valid(c) {
  return (
    require('../../shared.cjs').enabled('qq') &&
    require('../../shared.cjs').enabled('brain') &&
    !!context(c) &&
    !require('../pipeline/buffer').messageBufferManager.processingChannels.has(c.convKey)
  );
}
module.exports = { context, recent, valid };
