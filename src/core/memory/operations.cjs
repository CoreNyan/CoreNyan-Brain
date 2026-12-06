const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const fs = require('node:fs');
const path = require('node:path');
const { VAULT_DIR, recordMemory, recallMemory } = require('./memory-vault');
const NAMES = new Set(['record_memory', 'search_memory', 'read_memory']);
function executeMemoryOperation(name, args, context = {}) {
  try {
    if (name === 'record_memory') {
      const [title, body] = args.map((v) => String(v || '').trim());
      if (!title || !body || title.length > 120 || body.length > 6000) {
        return JSON.stringify({ ok: false, error: 'INVALID_MEMORY' });
      }
      const ok = recordMemory(title, body, {
        speaker: String(context.nickname || ''),
        source: String(context.source || ''),
        userId: String(context.userId || ''),
      });
      return JSON.stringify({
        ok,
        action: 'record_memory',
        ...(ok ? {} : { error: 'MEMORY_WRITE_FAILED' }),
      });
    }
    if (name === 'search_memory') {
      return recallMemory(String(args[0] || '')) || __lang('m_3c30ddaf089b');
    }
    if (name === 'read_memory') {
      const rel = String(args[0] || '');
      if (
        !rel ||
        path.isAbsolute(rel) ||
        rel.split(/[\\/]/).some((p) => p === '..' || p.startsWith('.')) ||
        !rel.endsWith('.md')
      ) {
        throw Error('INVALID_MEMORY_PATH');
      }
      const root = fs.realpathSync(VAULT_DIR);
      const file = fs.realpathSync(path.resolve(root, rel));
      if (!file.startsWith(root + path.sep)) {
        throw Error('MEMORY_PATH_OUTSIDE_VAULT');
      }
      const content = fs.readFileSync(file, 'utf8');
      const offset = Math.max(0, Math.floor(Number(args[1]) || 0));
      const limit = Math.min(6000, Math.max(200, Math.floor(Number(args[2]) || 3000)));
      return JSON.stringify({
        ok: true,
        path: rel,
        offset,
        nextOffset: Math.min(content.length, offset + limit),
        total: content.length,
        content: content.slice(offset, offset + limit),
      });
    }
    return JSON.stringify({ ok: false, error: 'UNKNOWN_MEMORY_TOOL' });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      error: error.code === 'ENOENT' ? 'MEMORY_NOT_FOUND' : error.message,
    });
  }
}
module.exports = { NAMES, executeMemoryOperation };
