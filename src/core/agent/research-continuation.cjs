'use strict';
const language = require('../prompt/templates.cjs').catalog('research-continuation');

// Only inspect outgoing prose, never tool arguments containing documents or search results.
function outgoingText(reply, tool) {
  if (tool && tool.name !== 'send_message') {
    return '';
  }
  return String(tool ? (tool.args.length === 1 ? tool.args[0] : tool.args[2] || '') : reply || '')
    .replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|「[^」]*」|"[^"\n]*"/g, '')
    .replace(/^\s*>.*$/gm, '')
    .replace(/\[\/?SEND[^\]]*\]/gi, '');
}

function deferredSearch(text) {
  const action =
    '(?:扒(?:一扒|一下)?|翻(?:一翻|一下)?|搜(?:索|一下|一搜|一查)?|查(?:一下|一查|查看|查)?|检索|联网核实)';
  return (
    new RegExp(
      '(?:要不要|要不|需不需要|需要.{0,8}吗|是否需要|想不想|如果你(?:想|需要)|你愿意的话)[^。！!\n]{0,36}' +
        action,
      'u'
    ).test(text) ||
    new RegExp(
      '(?:我|本姑娘|小可)(?:这就|马上|先|去|来|会|再|帮你|替你|可以|能){1,4}' +
        action +
        '[^。！!\n]{0,40}(?:稍等|等我|待会|稍后)',
      'u'
    ).test(text) ||
    new RegExp(
      '^(?:稍等[，, ]*)?(?:我|本姑娘|小可)(?:这就|马上|先|去|来|会|再|帮你|替你){1,4}' +
        action +
        '[^。！!\n]{0,50}[。！!~～ ]*$',
      'u'
    ).test(text.trim()) ||
    /(?:shall I|would you like me to|want me to)\s+(?:search|look (?:it |that )?up|browse)|(?:I'll|I will|let me)\s+(?:search|look (?:it |that )?up|browse)[^.!\n]{0,60}(?:get back|moment|later)/i.test(
      text
    )
  );
}

function createResearchContinuation() {
  let repairs = 0;
  let recovery = 0;
  let failed = null;
  let readable = false;
  let fetchTried = false;
  const paths = new Set();
  const cache = new Map();
  const web = require('./web-evidence.cjs');
  return {
    cached(tool) {
      const k = web.key(tool);
      const entry = k && cache.get(k);
      if (!entry) {
        return null;
      }
      entry.repeats++;
      return { value: entry.value, repeats: entry.repeats };
    },
    blockedReply() {
      return failed ? language.blocked : null;
    },
    record(tool, value) {
      if (!['web_search', 'search_web', 'web_fetch'].includes(tool?.name)) {
        return;
      }
      const result = web.normalize(tool.name, value);
      const key = web.key(tool);
      if (key && !cache.has(key)) {
        cache.set(key, { value: result, repeats: 0 });
      }
      paths.add(JSON.stringify([tool.name === 'web_fetch' ? 'fetch' : 'search', tool.args]));
      if (tool.name === 'web_fetch') {
        fetchTried = true;
      }
      if (result?.ok === false) {
        failed = {
          code: result.code || result.error,
          query: result.query,
          attempts: result.attempts,
        };
      } else if (result?.ok === true) {
        readable = true;
      }
    },
    inspect(reply, tool) {
      const text = outgoingText(reply, tool);
      if (text && failed && !readable && !fetchTried && recovery < 1) {
        recovery++;
        return { instruction: language.unavailable, attempt: recovery };
      }
      const promise =
        /(?:我|本姑娘|小可)(?:这就|马上|先|去|来|会|再|帮你|替你|可以|能){1,6}(?:扒(?:一扒|一下)?|搜(?:索|一下)?|查(?:一下)?|整理|生成|制作|修改|处理|核实|确认|翻(?:一翻|一下)?)[^。！!\n]{0,60}(?:别急|稍等|等我|待会|稍后|马上|这就|[~～])/.test(
          text
        );
      if (!promise && !deferredSearch(text)) {
        return null;
      }
      if (repairs >= 2) {
        return { exhausted: true };
      }
      repairs++;
      return { instruction: language.repair, attempt: repairs };
    },
  };
}

module.exports = { createResearchContinuation, deferredSearch, outgoingText };
