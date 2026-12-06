'use strict';
let instance;
function live() {
  if (instance) {
    return instance;
  }
  const path = require('node:path');
  const fs = require('node:fs');
  const { DatabaseSync } = require('node:sqlite');
  const file = path.resolve(__dirname, '../../../data/chat.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  instance = require('./event-store.cjs').createEventStore(db);
  instance.recover('channel-turn');
  instance.recover('channel-conversation');
  return instance;
}
module.exports = { live };
