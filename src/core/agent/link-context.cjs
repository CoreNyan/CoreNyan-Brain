'use strict';
const policy = require('../prompt/templates.cjs').catalog('link-context');
function links(input) {
  const source = String(input || '');
  if (
    /不要(?:联网|访问|打开|读取|点开)|别(?:联网|访问|打开|点开)|禁止(?:联网|访问)|不(?:用|要)打开|仅(?:讨论|分析)网址|只(?:讨论|分析)网址|do not (?:open|visit|fetch|browse)|don't (?:open|visit|fetch|browse)/i.test(
      source
    )
  ) {
    return [];
  }
  const text = source.replace(/```[\s\S]*?```|`[^`\n]*`/g, '').replace(/^\s*>.*$/gm, '');
  const result = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi)) {
    try {
      const u = new URL(m[0].replace(/[),.;!?]+$/g, ''));
      if (u.username || u.password || u.href.length > 4096) {
        continue;
      }
      if (
        ['api.xiaoheihe.cn', 'www.xiaoheihe.cn', 'xiaoheihe.cn'].includes(u.hostname) &&
        u.pathname === '/v3/bbs/app/api/web/share'
      ) {
        const id = u.searchParams.get('link_id');
        if (!id || !/^[a-z0-9]{6,64}$/i.test(id)) {
          continue;
        }
        u.search = '';
        u.searchParams.set('link_id', id);
      } else if (
        [...u.searchParams.keys()].some((k) =>
          /token|secret|password|session|signature|credential|api.?key|auth/i.test(k)
        )
      ) {
        continue;
      }
      u.hash = '';
      if (!result.includes(u.href)) {
        result.push(u.href);
      }
      if (result.length >= policy.maxLinks) {
        break;
      }
    } catch {}
  }
  return result;
}
async function prepare(input, { call, fresh = () => {} }) {
  const results = [];
  for (const url of links(input)) {
    fresh();
    let result;
    try {
      result = await call('web_fetch', [url]);
      if (typeof result === 'string') {
        try {
          result = JSON.parse(result);
        } catch {
          result = { ok: false, code: 'WEB_INVALID_RESULT' };
        }
      }
    } catch (e) {
      result = { ok: false, code: String(e.code || 'WEB_READ_FAILED') };
    }
    fresh();
    if (result && typeof result === 'object') {
      result = { ...result };
      if (typeof result.text === 'string' && result.text.length > policy.maxCharsPerResult) {
        result.text = result.text.slice(0, policy.maxCharsPerResult);
        result.truncated = true;
      }
    }
    results.push({ url, result });
  }
  return results.length
    ? {
        role: 'user',
        content: policy.prefix + '\n' + JSON.stringify(results) + '\n' + policy.guidance,
      }
    : null;
}
module.exports = { links, prepare };
