const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const ROOT = path.resolve(__dirname, '../../..');
const POLICY_PATH = path.join(ROOT, 'agent-policy.json');
const CHECKPOINT_ROOT = path.join(ROOT, '.agent-runtime');
function policy() {
  const configured = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
  if (!Number.isFinite(configured.toolBudgetMs) || configured.toolBudgetMs < 1000) {
    throw Error('INVALID_AGENT_BUDGET');
  }
  return configured;
}
// Balanced scanner supports JSON objects/arrays, escaped strings and parentheses inside text.
function parseToolCall(text) {
  const match = /\[\s*TOOL\s*[:：]\s*([a-zA-Z0-9_]+)\s*[(（]/i.exec(text);
  if (!match) {
    return null;
  }
  const start = match.index;
  const argsStart = start + match[0].length;
  let quote = null;
  let escaped = false;
  let stack = [];
  let cur = '';
  let args = [];
  const decode = (value) => {
    value = value.trim();
    if (!value) {
      return '';
    }
    try {
      return JSON.parse(value);
    } catch {
      if (/^[{\["]/.test(value)) {
        throw Error('INVALID_TOOL_ARGUMENT');
      }
    }
    if (value.startsWith("'") && value.endsWith("'")) {
      return value.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    }
    return value;
  };
  for (let i = argsStart; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ('([{'.includes(ch)) {
      stack.push(ch);
      cur += ch;
      continue;
    }
    if ((ch === ')' || ch === '）') && stack.length === 0) {
      const tail = /^\s*\]/.exec(text.slice(i + 1));
      if (!tail) {
        return null;
      }
      try {
        if (cur.trim()) {
          args.push(decode(cur));
        }
      } catch {
        return null;
      }
      const end = i + 1 + tail[0].length;
      const name =
        {
          drawimage: 'draw_image',
          paint: 'draw_image',
          generate_image: 'draw_image',
          describeimage: 'describe_image',
        }[match[1].toLowerCase()] || match[1].toLowerCase();
      return {
        name,
        args,
        start,
        end,
        raw: text.slice(start, end),
        rawArgs: text.slice(argsStart, i),
      };
    }
    if (')]}'.includes(ch)) {
      if (stack.pop() !== { ')': '(', ']': '[', '}': '{' }[ch]) {
        return null;
      }
      cur += ch;
      continue;
    }
    if (ch === ',' && stack.length === 0) {
      try {
        args.push(decode(cur));
      } catch {
        return null;
      }
      cur = '';
    } else {
      cur += ch;
    }
  }
  return null;
}
async function checkpoint(scope, messages) {
  await fs.promises.mkdir(CHECKPOINT_ROOT, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  await fs.promises.writeFile(
    path.join(CHECKPOINT_ROOT, id + '.json'),
    JSON.stringify({ scope, messages, at: Date.now() }),
    { mode: 0o600 }
  );
  return id;
}
async function resume(id, scope) {
  if (!/^[a-f0-9-]{36}$/.test(id)) {
    throw Error('INVALID_TASK_ID');
  }
  const saved = JSON.parse(
    await fs.promises.readFile(path.join(CHECKPOINT_ROOT, id + '.json'), 'utf8')
  );
  if (saved.scope !== scope) {
    throw Error('TASK_SCOPE_DENIED');
  }
  return JSON.stringify({
    taskId: id,
    history: saved.messages,
    note: 'Continue from confirmed tool results. Do not repeat already delivered actions.',
  });
}
module.exports = { policy, parseToolCall, checkpoint, resume };
