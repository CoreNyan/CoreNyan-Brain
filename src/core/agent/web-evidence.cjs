'use strict';
const NAMES = new Set(['web_fetch', 'web_search', 'search_web']);
function decode(value) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {}
  }
  return value;
}
function normalize(name, value) {
  const v = decode(value);
  if (!NAMES.has(name) || !v || typeof v !== 'object') {
    return v;
  }
  // Old receipts may contain compressed bytes already corrupted by UTF-8 decoding.
  const text = typeof v.text === 'string' ? v.text : '';
  if (
    name === 'web_fetch' &&
    text &&
    (/^\x1f[\ufffd\x8b]\x08/.test(text) ||
      (text.match(/\ufffd|[\x00-\x08\x0e-\x1f]/g) || []).length > Math.max(20, text.length * 0.05))
  ) {
    return {
      ...v,
      ok: false,
      code: 'WEB_CONTENT_DECODE_FAILED',
      retryable: false,
      text: '',
      contentReadable: false,
    };
  }
  return v;
}
function sources(value) {
  return (value.sources || []).map((s) => ({
    title: String(s.title || '').slice(0, 300),
    url: String(s.url || '').slice(0, 4096),
    snippet: String(s.snippet || '').slice(0, 600),
    ...(s.publishedAt ? { publishedAt: s.publishedAt } : {}),
  }));
}
function compact(name, value, limit = 1800) {
  const v = normalize(name, value);
  if (!v || typeof v !== 'object') {
    return v;
  }
  const out = {};
  for (const k of [
    'ok',
    'status',
    'source',
    'finalUrl',
    'query',
    'title',
    'checkedAt',
    'fetchedAt',
    'publishedAt',
    'httpStatus',
    'code',
    'error',
    'reason',
    'retryable',
    'contentReadable',
    'cached',
    'duplicateRequests',
  ]) {
    if (v[k] !== undefined) {
      out[k] = v[k];
    }
  }
  if (Array.isArray(v.sources)) {
    out.sources = sources(v);
  }
  if (Array.isArray(v.pages)) {
    out.pages = v.pages;
  }
  if (name === 'web_fetch') {
    if (typeof v.text === 'string') {
      out.text = v.text.slice(0, limit);
      out.textTruncated = v.text.length > limit || v.truncated === true || v.textTruncated === true;
    }
    if (v.metadata) {
      out.metadata = v.metadata;
    }
    if (v.links) {
      out.links = v.links;
    }
  } else if (v.message) {
    out.message = String(v.message).slice(0, limit);
    out.messageTruncated = v.message.length > limit || v.messageTruncated === true;
  }
  return out;
}
function key(call) {
  if (!NAMES.has(call?.name)) {
    return null;
  }
  const args = call.args || [];
  if (call.name === 'web_fetch') {
    try {
      const u = new URL(args[0]);
      u.hash = '';
      return 'fetch:' + u.href;
    } catch {}
  }
  return 'search:' + JSON.stringify(args);
}
module.exports = { NAMES, normalize, sources, compact, key };
