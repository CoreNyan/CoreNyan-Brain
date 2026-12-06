'use strict';
const { parseToolCall } = require('../../core/agent/runtime.cjs');
const shared = require('../../shared.cjs');
const { names } = require(shared.ROOT + '/profile-protocol.cjs');
const aliases = Object.fromEntries(
  names.flatMap((name) => [
    [name, name],
    [name.replaceAll('_', ''), name],
  ])
);
const signatures = {
  get_qq_avatar: ['kind', 'id', 'question'],
  get_qq_user_info: ['user_id'],
  get_qq_group_info: ['group_id'],
  get_qq_member_info: ['user_id', 'group_id'],
};
const marker = /<\s*\/?\s*(?:[|｜]\s*){1,2}(?:DSML|END)\b/i;
const partial = /<\s*\/?\s*(?:[|｜]\s*){1,2}(?:D(?:S(?:M(?:L)?)?)?|E(?:N(?:D)?)?)?\s*$/i;
const tag = /<\s*\/?\s*(?:[|｜]\s*){1,2}(?:DSML|END)\b[^>]*>/gi;
const bare = new RegExp('^\\s*(?:' + Object.keys(aliases).join('|') + ')\\s*\\(', 'i');
const searchMarkup = /<\s*\/?\s*(?:web_search|search_web|tool)\b/i;
function hasProviderMarkup(text) {
  return (
    marker.test(String(text || '')) ||
    partial.test(String(text || '')) ||
    /<\/?tool_?call\b/i.test(String(text || '')) ||
    searchMarkup.test(String(text || ''))
  );
}
function normalizeSearchMarkup(text) {
  // This provider sometimes emits XML search envelopes instead of the documented
  // bracket protocol. Convert only these two read-only tools, never arbitrary writes.
  const envelope = /<tool>\s*([\s\S]*?)\s*<\/tool>/i.exec(text);
  if (envelope) {
    if (
      searchMarkup.test(text.slice(0, envelope.index)) ||
      /[`<>]/.test(text.slice(0, envelope.index)) ||
      text.slice(envelope.index + envelope[0].length).trim()
    ) {
      return { text: '', invalid: true };
    }
    const wrapped = '[TOOL: ' + envelope[1] + ']';
    const call = parseToolCall(wrapped);
    if (
      !call ||
      call.start !== 0 ||
      call.end !== wrapped.length ||
      !['web_search', 'search_web'].includes(call.name) ||
      call.args.length !== 1 ||
      typeof call.args[0] !== 'string' ||
      !call.args[0].trim() ||
      call.args[0].length > 2000
    ) {
      return { text: '', invalid: true };
    }
    return {
      text: '[TOOL: ' + call.name + '(' + JSON.stringify(call.args[0]) + ')]',
      invalid: false,
    };
  }
  const match =
    /<(web_search|search_web)\s+query=(?:"([^"<>]*)"|'([^'<>]*)')\s*(?:\/\s*>|>\s*<\/\1\s*>)/i.exec(
      text
    );
  if (
    !match ||
    searchMarkup.test(text.slice(0, match.index) + text.slice(match.index + match[0].length)) ||
    text.slice(match.index + match[0].length).trim() ||
    /[`<>]/.test(text.slice(0, match.index))
  ) {
    return { text: '', invalid: true };
  }
  const query = (match[2] ?? match[3]).replace(
    /&(?:quot|apos|amp|lt|gt|#\d+|#x[\da-f]+);/gi,
    (entity) => {
      const name = entity.slice(1, -1).toLowerCase();
      const known = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
      if (known[name]) {
        return known[name];
      }
      const n = name.startsWith('#x') ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
  );
  if (!query.trim() || query.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(query)) {
    return { text: '', invalid: true };
  }
  return {
    text: '[TOOL: ' + match[1].toLowerCase() + '(' + JSON.stringify(query) + ')]',
    invalid: false,
  };
}
function hasLeakedToolSyntax(text) {
  return hasProviderMarkup(text) || bare.test(String(text || ''));
}
// Textual tool envelopes are executable protocol, never outgoing prose. Inspect
// the complete response before stripping tags or splitting it into chat bubbles.
function hasTextToolSyntax(text) {
  return /\[\s*\/?\s*TOOL\b/i.test(String(text || ''));
}
function normalizeTextTools(text) {
  const normalized = text;
  let offset = 0;
  while (offset < normalized.length) {
    const rest = normalized.slice(offset);
    const marker = /\[\s*\/?\s*TOOL\b/i.exec(rest);
    if (!marker) {
      break;
    }
    const candidate = rest.slice(marker.index);
    const call = parseToolCall(candidate);
    if (!call || call.start !== 0) {
      return { text: '', invalid: true };
    }
    offset += marker.index + call.end;
  }
  return { text: normalized, invalid: false };
}
function canonicalCall(name, args) {
  const mapped = aliases[String(name).toLowerCase()];
  if (!mapped) {
    return null;
  }
  if (!Array.isArray(args)) {
    if (!args || typeof args !== 'object') {
      return null;
    }
    const keys = signatures[mapped];
    if (Object.keys(args).some((k) => !keys.includes(k))) {
      return null;
    }
    args = keys.map((k) => args[k] ?? '');
  }
  if (
    args.length > signatures[mapped].length ||
    args.some((a) => typeof a !== 'string' && typeof a !== 'number')
  ) {
    return null;
  }
  if (mapped === 'get_qq_avatar' && !['user', 'group'].includes(args[0])) {
    return null;
  }
  return '[TOOL: ' + mapped + '(' + args.map((a) => JSON.stringify(a)).join(', ') + ')]';
}
function normalizeToolOutput(raw, nativeCalls = []) {
  const text = String(raw || '');
  if (!nativeCalls.length && searchMarkup.test(text)) {
    return normalizeSearchMarkup(text);
  }
  if (nativeCalls.length) {
    const converted = [];
    const calls = [];
    for (const call of nativeCalls) {
      try {
        const value = require('../../core/agent/tool-contract.cjs').fromNative(call);
        calls.push(value);
        converted.push(value.raw);
      } catch {
        return { invalid: true, text: '' };
      }
    }
    // Native assistant content precedes its calls; preserve it for shared ordered delivery.
    if (hasTextToolSyntax(text) || hasProviderMarkup(text)) {
      return { text: '', invalid: true };
    }
    return { text: [text.trim(), ...converted].filter(Boolean).join('\n'), calls, invalid: false };
  }
  const marked = hasProviderMarkup(text);
  if (!marked && !bare.test(text)) {
    return normalizeTextTools(text);
  }
  // Recover only an unambiguous whole tool expression. Prose, unknown names,
  // truncated calls and mixed payloads cannot be executed or sent as chat.
  const body = text.replace(tag, '').trim();
  const wrapped = body.startsWith('[TOOL:') ? body : '[TOOL: ' + body + ']';
  const parsed = parseToolCall(wrapped);
  if (!parsed || parsed.start !== 0 || parsed.end !== wrapped.length) {
    return { text: '', invalid: true };
  }
  const call = canonicalCall(parsed.name, parsed.args);
  return call ? { text: call, invalid: false } : { text: '', invalid: true };
}
module.exports = { hasProviderMarkup, hasLeakedToolSyntax, hasTextToolSyntax, normalizeToolOutput };
