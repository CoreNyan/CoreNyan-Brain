const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, 'chat_history.db');

class ChatHistoryStore {
  constructor(logger) {
    this.log = logger || console.log;
    try {
      this.db = new DatabaseSync(DB_PATH);
      this.init();
      this.log('[MEMORY] SQLite 持久化历史记忆库已挂载:', DB_PATH);
    } catch (e) {
      this.log('[MEMORY]ERROR_CHAT_HISTORY: 初始化数据库失败:', e.message);
    }
  }

  init() {
    if (!this.db) {
      return;
    }
    this.db.exec(`
            CREATE TABLE IF NOT EXISTS conversation_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_key TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_channel_created ON conversation_history(channel_key, created_at);
        `);
  }

  saveMessage(channelKey, role, content) {
    if (!this.db || !channelKey || !content) {
      return;
    }
    try {
      const stmt = this.db.prepare(`
                INSERT INTO conversation_history (channel_key, role, content, created_at)
                VALUES (?, ?, ?, ?)
            `);
      stmt.run(String(channelKey), String(role), String(content), Date.now());
    } catch (e) {
      this.log('[MEMORY]ERROR_CHAT_HISTORY: 写入历史记录异常:', e.message);
    }
  }

  // 重启时加载指定频道的最近 N 轮记录
  loadRecent(channelKey, limit = 20) {
    if (!this.db || !channelKey) {
      return [];
    }
    try {
      const stmt = this.db.prepare(`
                SELECT role, content FROM conversation_history
                WHERE channel_key = ?
                ORDER BY id DESC
                LIMIT ?
            `);
      const rows = stmt.all(String(channelKey), limit);
      return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
    } catch (e) {
      this.log('[MEMORY]ERROR_CHAT_HISTORY: 读取历史记录异常:', e.message);
      return [];
    }
  }

  // 获取所有活跃频道的最近记录（启动恢复）
  loadAllActiveChannels(limitPerChannel = 20) {
    if (!this.db) {
      return new Map();
    }
    try {
      const channelsStmt = this.db.prepare(`SELECT DISTINCT channel_key FROM conversation_history`);
      const channels = channelsStmt.all();
      const result = new Map();
      for (const c of channels) {
        const k = c.channel_key;
        result.set(k, this.loadRecent(k, limitPerChannel));
      }
      return result;
    } catch (e) {
      this.log('[MEMORY]ERROR_CHAT_HISTORY: 批量加载频道异常:', e.message);
      return new Map();
    }
  }

  // 倒带查看上下文 (rewind)，支持指定频道或跨频道查阅
  rewind(channelKey, count = 10) {
    if (!this.db || !channelKey) {
      return '【倒带功能】：暂未查询到历史记录。';
    }
    const num = Math.min(30, Math.max(3, parseInt(count) || 10));
    try {
      const stmt = this.db.prepare(`
                SELECT role, content, created_at FROM conversation_history
                WHERE channel_key = ?
                ORDER BY id DESC
                LIMIT ?
            `);
      const rows = stmt.all(String(channelKey), num).reverse();
      if (!rows || rows.length === 0) {
        return `【倒带回溯记录】：频道 [${channelKey}] 暂无更早记录。`;
      }
      const formatted = rows
        .map((r, i) => {
          const d = new Date(r.created_at);
          const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
          const speaker = r.role === 'assistant' ? '小可' : '对方/上下文';
          return `[#${i + 1} ${timeStr}] ${speaker}: ${r.content}`;
        })
        .join('\n');
      return `【倒带回溯成功（已查阅前 ${rows.length} 轮历史上下文）】:\n${formatted}`;
    } catch (e) {
      return `【倒带异常】: ${e.message}`;
    }
  }

  // 跨频道搜索群友或关键词聊天记录（查“群里那个xxx是谁”或“刚才谁说了什么”）
  searchHistory(keyword, limit = 10) {
    if (!this.db || !keyword) {
      return '【检索记录】：请输入要检索的关键词或群友名字。';
    }
    const num = Math.min(25, Math.max(1, parseInt(limit) || 10));
    try {
      const pattern = `%${keyword.trim()}%`;
      const stmt = this.db.prepare(`
                SELECT channel_key, role, content, created_at FROM conversation_history
                WHERE content LIKE ?
                ORDER BY id DESC
                LIMIT ?
            `);
      const rows = stmt.all(pattern, num);
      if (!rows || rows.length === 0) {
        return `【检索记录】：历史对话库中暂未找到包含 "${keyword}" 的任何聊天记录。`;
      }
      const formatted = rows
        .map((r, i) => {
          const d = new Date(r.created_at);
          const timeStr = `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          const speaker = r.role === 'assistant' ? '小可' : '群友/玩家';
          return `[#${i + 1} ${timeStr} 频道:${r.channel_key}] ${speaker}: ${r.content}`;
        })
        .join('\n');
      return `【聊天记录检索成功（找到最近 ${rows.length} 条涉及 "${keyword}" 的发言）】:\n${formatted}`;
    } catch (e) {
      return `【检索记录异常】: ${e.message}`;
    }
  }
}

module.exports = ChatHistoryStore;
