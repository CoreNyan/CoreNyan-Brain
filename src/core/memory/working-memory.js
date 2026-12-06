const __lang = require('../../shared.cjs').language('corenyan-brain');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const { log } = require('../../utils/logger');

// 运行时工作记忆（全局环形缓冲区，最近 10 分钟）
const WORKING_MEMORY_LIMIT = 20;
const WORKING_MEMORY_TTL_MS = 10 * 60 * 1000;
const workingMemoryLog = [];

function recordWorkingMemory(channelDesc, speaker, message, actionNote = '') {
  const now = Date.now();
  const entry = {
    time: now,
    channelDesc,
    speaker,
    message: message ? message.slice(0, 100) : '',
    actionNote: actionNote ? actionNote.slice(0, 80) : '',
  };
  workingMemoryLog.push(entry);
  while (workingMemoryLog.length > WORKING_MEMORY_LIMIT) {
    workingMemoryLog.shift();
  }
}

function getWorkingMemoryContext(channelDesc = null) {
  const now = Date.now();
  const valid = workingMemoryLog.filter(
    (e) =>
      now - e.time <= WORKING_MEMORY_TTL_MS &&
      (channelDesc == null || e.channelDesc === channelDesc)
  );
  if (valid.length === 0) {
    return __lang('m_f43887b86d0a');
  }
  return valid
    .map((e) => {
      const timeStr = new Date(e.time).toLocaleTimeString('zh-CN', { hour12: false });
      let text = `[${timeStr} ${e.channelDesc}] ${e.speaker}: "${e.message}"`;
      if (e.actionNote) {
        text += __lang('m_4b99dbf57b2e', [e.actionNote]);
      }
      return text;
    })
    .join('\n');
}

// ----------------------------------------------------
// SQLite 持久化多轮历史会话记忆库 (ChatHistoryStore)
// ----------------------------------------------------
const DB_FILE = path.resolve(__dirname, '../../../chat_history.db');
const db = new DatabaseSync(DB_FILE);

db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_key TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conv_channel ON conversation_history(channel_key);
`);
// Nullable metadata is additive; old rows stay untouched and explicitly unknown.
if (
  !db
    .prepare('PRAGMA table_info(conversation_history)')
    .all()
    .some((column) => column.name === 'reply_to_json')
) {
  db.exec('ALTER TABLE conversation_history ADD COLUMN reply_to_json TEXT');
}
log(__lang('m_c6e3f0b936d1', [DB_FILE]));

if (
  !db
    .prepare('PRAGMA table_info(conversation_history)')
    .all()
    .some((column) => column.name === 'context_kind')
) {
  db.exec("ALTER TABLE conversation_history ADD COLUMN context_kind TEXT NOT NULL DEFAULT 'chat'");
}
db.exec('CREATE INDEX IF NOT EXISTS idx_conv_turn ON conversation_history(channel_key, role, id)');
const readHistory = require('./history-context.cjs').createHistoryReader(db);

const stmtInsertHistory = db.prepare(`
    INSERT INTO conversation_history (channel_key, role, content, created_at, reply_to_json, context_kind)
    VALUES (?, ?, ?, ?, ?, ?)
`);

function getHistory(key) {
  try {
    return readHistory(key);
  } catch (e) {
    log(__lang('m_3f74caa46a5c'), e.message);
    return [];
  }
}

function appendHistory(key, userMsg, assistantReply, { kind = 'chat' } = {}) {
  try {
    const now = Date.now();
    if (userMsg) {
      stmtInsertHistory.run(key, 'user', userMsg, now, null, kind === 'event' ? 'event' : 'chat');
    }
    if (assistantReply) {
      const entries = Array.isArray(assistantReply)
        ? assistantReply
        : [{ content: assistantReply }];
      for (const entry of entries) {
        if (typeof entry.content === 'string' && entry.content) {
          stmtInsertHistory.run(
            key,
            'assistant',
            entry.content,
            now,
            entry.replyTo ? JSON.stringify(entry.replyTo) : null,
            kind === 'event' ? 'event' : 'chat'
          );
        }
      }
    }
  } catch (e) {
    log(__lang('m_29c376c8b07d'), e.message);
  }
}

function rewindHistory(channelKey, count = 10) {
  if (!channelKey) {
    return __lang('m_0356969fabb2');
  }
  const num = Math.min(30, Math.max(3, parseInt(count, 10) || 10));
  try {
    const stmt = db.prepare(`
            SELECT role, content, created_at FROM conversation_history
            WHERE channel_key = ?
            ORDER BY id DESC
            LIMIT ?
        `);
    const rows = stmt.all(String(channelKey), num).reverse();
    if (!rows || rows.length === 0) {
      return __lang('m_e064661ff7fb', [channelKey]);
    }
    const formatted = rows
      .map((r, i) => {
        const d = new Date(r.created_at);
        const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
        const speaker =
          r.role === 'assistant' ? __lang('m_e881b12deb59') : __lang('m_82b8ef5f5a58');
        return `[#${i + 1} ${timeStr}] ${speaker}: ${String(r.content || '').slice(0, 300)}`;
      })
      .join('\n');
    return __lang('m_ddc44211ddd9', [rows.length, formatted]);
  } catch (e) {
    return __lang('m_81a4574d7fe4', [e.message]);
  }
}

function searchHistory(keyword, limit = 10, currentChannelKey = '') {
  const cleanKw = String(keyword || '').trim();
  if (!cleanKw) {
    return __lang('m_367eaef16fe9');
  }
  const num = Math.min(25, Math.max(1, parseInt(limit, 10) || 10));
  try {
    const pattern = `%${cleanKw}%`;
    const stmt = db.prepare(`
            SELECT channel_key, role, content, created_at FROM conversation_history
            WHERE content LIKE ?
              AND (channel_key = ? OR channel_key = 'mc_public' OR channel_key LIKE 'qq_group_%')
            ORDER BY id DESC
            LIMIT ?
        `);
    const rows = stmt.all(pattern, String(currentChannelKey || ''), num);
    if (!rows || rows.length === 0) {
      return __lang('m_5db43a751134', [cleanKw]);
    }
    const formatted = rows
      .map((r, i) => {
        const d = new Date(r.created_at);
        const timeStr = __lang('m_584530d0c864', [
          d.getMonth() + 1,
          d.getDate(),
          String(d.getHours()).padStart(2, '0'),
          String(d.getMinutes()).padStart(2, '0'),
        ]);
        const speaker =
          r.role === 'assistant' ? __lang('m_e881b12deb59') : __lang('m_61a12cfda14a');
        return __lang('m_76e4de2b0f47', [
          i + 1,
          timeStr,
          r.channel_key,
          speaker,
          String(r.content || '').slice(0, 260),
        ]);
      })
      .join('\n');
    return __lang('m_99b7617ed63d', [rows.length, cleanKw, formatted]);
  } catch (e) {
    return __lang('m_66e0465ec0a1', [e.message]);
  }
}

module.exports = {
  recordWorkingMemory,
  getWorkingMemoryContext,
  getHistory,
  appendHistory,
  rewindHistory,
  searchHistory,
};
