'use strict';

// Approximate tokens without depending on a provider tokenizer. CJK characters
// are close to one token; ASCII text averages four characters per token.
const LIMIT = 16000;
const KEEP_RECENT = 16;
function estimate(value) {
  const text = String(value || '');
  let cjk = 0;
  for (const ch of text) {
    if (/\p{Script=Han}/u.test(ch)) {
      cjk++;
    }
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}
function compactHistory(history = [], limit = LIMIT) {
  const rows = Array.isArray(history) ? history : [];
  if (rows.reduce((sum, row) => sum + estimate(row.content), 0) <= limit) {
    return { history: rows, compacted: false, omitted: 0 };
  }
  const recent = rows.slice(-Math.min(KEEP_RECENT, rows.length));
  const older = rows.slice(0, -recent.length);
  while (recent.length > 4 && recent.reduce((sum, row) => sum + estimate(row.content), 0) > limit) {
    older.push(recent.shift());
  }
  const snippets = older
    .slice(-16)
    .filter((row) => ['user', 'assistant'].includes(row.role) && String(row.content || '').trim())
    .map(
      (row) =>
        `${row.role === 'user' ? '用户' : '小可'}：${String(row.content).replace(/\s+/g, ' ').slice(0, 220)}`
    );
  return {
    history: recent,
    summary: require('../prompt/templates.cjs').render('context/history-summary.txt', {
      p0: older.length,
      p1: snippets.join('\n') || '（无可提取的对话文本）',
    }),
    compacted: true,
    omitted: older.length,
  };
}
// Character chat keeps complete recent exchanges, without summarizing the same
// messages into another system instruction. Current input is never truncated.
function characterHistory(history = [], { system = '', input = '', limit = LIMIT } = {}) {
  const turns = [];
  for (const row of history) {
    if (!['user', 'assistant'].includes(row.role)) {
      continue;
    }
    if (row.role === 'user' || !turns.length) {
      turns.push([]);
    }
    turns.at(-1).push(row);
  }
  const language = require('../prompt/templates.cjs').catalog('character-chat');
  let remaining = Math.max(
    0,
    limit - estimate(system) - estimate(input) - estimate(language.history) - 8
  );
  const selected = [];
  for (const turn of turns.slice(-6).reverse()) {
    const size = estimate(JSON.stringify(turn));
    if (size > remaining) {
      break;
    }
    remaining -= size;
    selected.unshift(...turn);
  }
  // Keep the live exchange in native roles so acknowledgements and corrections
  // attach to the reply they answer. Older speech remains attributed background.
  const starts = selected.flatMap((row, index) => (row.role === 'user' ? [index] : []));
  const split = starts.length > 2 ? starts.at(-2) : 0;
  const older = selected.slice(0, split);
  const recent = selected.slice(split);
  return {
    history: [
      ...(older.length
        ? [{ role: 'user', content: language.history + '\n' + JSON.stringify(older) }]
        : []),
      ...recent,
    ],
    compacted: false,
    omitted: history.length - selected.length,
  };
}
function characterInput(content) {
  return '【当前消息及附件】\n' + content;
}
module.exports = { LIMIT, estimate, compactHistory, characterHistory, characterInput };
