const __lang = require('../../shared.cjs').language('corenyan-brain');
const fs = require('fs');
const path = require('path');
const { log } = require('../../utils/logger');

const VAULT_DIR = path.resolve(__dirname, '../../../memory-vault');

function extractKeywords(query) {
  if (!query) {
    return [];
  }
  const cleaned = String(query)
    .replace(/\[CQ:[^\]]+\]/gi, ' ')
    .replace(
      /(?:是谁呀|是谁啊|是谁呢|是谁|是什么人|是哪位|是哪个|是什么|干嘛的|认识吗|你知道|请问|一下|群里那个|那个|关于|的资料|的信息)/g,
      ' '
    );
  const tokens = [];
  const latinMatches = cleaned.match(/[a-zA-Z0-9_]{2,}/g) || [];
  for (const m of latinMatches) {
    tokens.push(m);
  }
  const hanMatches = cleaned.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const h of hanMatches) {
    tokens.push(h);
    if (h.length > 4) {
      for (let i = 0; i <= h.length - 2; i++) {
        tokens.push(h.slice(i, i + 2));
      }
    }
  }
  const stopWords = new Set([
    __lang('m_29dda234dfa3'),
    __lang('m_1d57c0fe68f2'),
    __lang('m_6f409884bb8c'),
    __lang('m_5f39cd7e7a64'),
    __lang('m_c98bd1e6b6a0'),
    __lang('m_e881b12deb59'),
    __lang('m_7c8ab47bc784'),
    __lang('m_2fda3d6ec667'),
    __lang('m_080594935974'),
    __lang('m_977b5d627b37'),
    __lang('m_24e2acc5f512'),
    __lang('m_2161f1ab5a1f'),
    __lang('m_5892219e9e87'),
    __lang('m_b79cb26e1cea'),
  ]);
  return Array.from(new Set(tokens.filter((w) => w.length >= 2 && !stopWords.has(w))));
}

function recordMemory(title, content, extra = {}) {
  try {
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: process.env.TZ || 'Asia/Shanghai',
    });
    const dailyLogsDir = path.join(VAULT_DIR, '03-daily-logs');
    if (!fs.existsSync(dailyLogsDir)) {
      fs.mkdirSync(dailyLogsDir, { recursive: true });
    }

    const dailyFile = path.join(dailyLogsDir, `daily-${today}.md`);
    const timeStr = new Date().toTimeString().slice(0, 8);

    // 如果文件不存在，初始化结构化元数据头
    if (!fs.existsSync(dailyFile)) {
      const header = __lang('m_d5cbdeae541a', [today, today, today]);
      fs.writeFileSync(dailyFile, header, 'utf8');
    }

    const entry = `- **[${timeStr}] ${title}**: ${content}${Object.keys(extra).length ? __lang('m_45d35cb15f2d', [JSON.stringify(extra)]) : ''}\n`;
    fs.appendFileSync(dailyFile, entry, 'utf8');
    return true;
  } catch (e) {
    log(__lang('m_f4b08908591d'), e.message);
    return false;
  }
}

function recallMemory(query, { limit = 3, snippetChars = 1800 } = {}) {
  const keywords = extractKeywords(query);
  if (keywords.length === 0) {
    return '';
  }

  const results = [];
  function scanDir(dir) {
    if (!fs.existsSync(dir)) {
      return;
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // 排除备份目录
        if (entry.name === 'backups' || entry.name.startsWith('.')) {
          continue;
        }
        scanDir(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          let score = 0;
          for (const kw of keywords) {
            const reg = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
            const m = content.match(reg);
            if (m) {
              score += Math.min(5, m.length);
            }
            if (entry.name.toLowerCase().includes(kw.toLowerCase())) {
              score += 20;
            }
            if (content.slice(0, 180).toLowerCase().includes(kw.toLowerCase())) {
              score += 12;
            }
          }
          if (score > 0) {
            results.push({ path: fullPath, name: entry.name, score, content });
          }
        } catch (e) {}
      }
    }
  }

  scanDir(VAULT_DIR);
  results.sort((a, b) => b.score - a.score);

  const top = results.slice(0, limit);
  if (top.length === 0) {
    return '';
  }

  return (
    __lang('m_cd5252528bd7') +
    top
      .map((t) => {
        let idx = -1;
        for (const kw of [...keywords].sort((a, b) => b.length - a.length)) {
          const bodyPos = t.content.toLowerCase().indexOf(kw.toLowerCase(), 300);
          const pos = bodyPos >= 0 ? bodyPos : t.content.toLowerCase().indexOf(kw.toLowerCase());
          if (pos !== -1) {
            idx = pos;
            break;
          }
        }
        const start = idx > 120 ? idx - 80 : 0;
        const snippet = (
          t.content.slice(0, 300) +
          '\n' +
          t.content.slice(start, start + snippetChars)
        ).replace(/\r?\n+/g, ' ');
        return `- [${t.name}] ${start > 0 ? '...' : ''}${snippet}...`;
      })
      .join('\n')
  );
}

module.exports = {
  extractKeywords,
  recordMemory,
  recallMemory,
  VAULT_DIR,
};
