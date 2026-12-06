const __prompt = require('../prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
function meaningQuery(packet) {
  let input = String(packet?.current_text ?? packet?.message ?? '').trim();
  input = input
    .replace(/\[CQ:at,[^\]]+\]/g, '')
    .replace(/^(?:[@＠]?\s*(?:小可|可可|CoreNyan))[，,：:\s]*/i, '')
    .trim();
  // Known community entry/node identifiers use local knowledge, not a generic slang search.
  if (
    !/什么意思|什么梗|啥意思|是啥意思|是什么梗/.test(input) &&
    /(?:^|[^A-Za-z])(?:ip|technical|tech)(?=$|[^A-Za-z])/i.test(input)
  ) {
    return null;
  }
  if (require('./authorized-forward').qqPrivateRequest(input)) {
    return null;
  }
  const match = input.match(
    /^(?:请问|你知道|查一下|搜一下|解释一下)?\s*[“「『"']?(.{2,32}?)[”」』"']?\s*(?:是(?:个)?什么(?:意思|梗)|什么意思|啥意思|是啥(?:意思|梗)|这个(?:词|梗)(?:是)?什么意思)[啊呀呢吗？?！!。\s]*$/u
  );
  // Only trigger automatic word-meaning search when the user explicitly asks what a term/meme means.
  // Never treat bare addressed words (like "@小可 AI", "@小可 bot", "@小可 布丁") as dictionary queries!
  if (!match) {
    return null;
  }
  const term = match[1].replace(/[“”「」『』"']/g, '').trim();
  if (
    !/^[\p{L}\p{N} _+\-·]{2,32}$/u.test(term) ||
    /\d{5,}|密码|令牌|密钥|token|secret|api.?key/i.test(term)
  ) {
    return null;
  }
  if (require('../../safety/index.cjs').reason(term)) {
    return null;
  }
  return { term, query: __lang('m_c6cd2db4dc21', [term]) };
}
function meaningContext(lookup, result) {
  return __prompt('m_789a22433e58', [lookup.term, result]);
}
module.exports = { meaningQuery, meaningContext };
