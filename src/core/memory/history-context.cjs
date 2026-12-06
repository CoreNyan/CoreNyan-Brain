const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const limits = require('../../../config/history-context.json');
// Count human input turns, not reply bubbles. SQLite remains the source of truth.
function createHistoryReader(db, options = limits) {
  const maxTurns = Math.max(1, Math.min(64, Number(options.maxTurns) || limits.maxTurns));
  const maxChars = Math.max(1000, Number(options.maxChars) || limits.maxChars);
  const legacyEvent = __lang('m_8be9bc6383c7');
  const stmt = db.prepare(`
  WITH anchors AS (
   SELECT id FROM conversation_history
   WHERE channel_key=? AND role='user' AND context_kind='chat' AND content NOT LIKE ?
   ORDER BY id DESC LIMIT ?
  )
  SELECT id,role,content,reply_to_json,created_at FROM conversation_history
  WHERE channel_key=? AND context_kind='chat' AND id >= (SELECT MIN(id) FROM anchors)
    AND NOT (role='user' AND content LIKE ?)
  ORDER BY id ASC
 `);
  return (key) => {
    const rows = stmt.all(key, legacyEvent, maxTurns, key, legacyEvent).map((row) => {
      let replyTo = null;
      try {
        replyTo = JSON.parse(row.reply_to_json || 'null');
      } catch {}
      return {
        id: row.id,
        role: row.role,
        content: row.content,
        created: row.created_at,
        ...(replyTo ? { replyTo } : {}),
      };
    });
    // Remove contaminated generations before budgeting; keep the original DB evidence.
    const clean = require('../pipeline/conversation-identity').visibleHistory(rows);
    const turns = [];
    for (const row of clean) {
      if (row.role === 'user') {
        turns.push([]);
      }
      if (turns.length) {
        turns.at(-1).push(row);
      }
    }
    let chars = turns.flat().reduce((sum, row) => sum + row.content.length, 0);
    while (chars > maxChars && turns.length > 1) {
      chars -= turns.shift().reduce((sum, row) => sum + row.content.length, 0);
    }
    // Bound a single pathological turn while retaining its initiating user request.
    let remaining = maxChars;
    return turns.flat().flatMap((row) => {
      if (remaining <= 0) {
        return [];
      }
      const content = row.content.slice(0, remaining);
      remaining -= content.length;
      return [{ ...row, content }];
    });
  };
}
module.exports = { createHistoryReader };
