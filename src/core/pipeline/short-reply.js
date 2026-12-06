const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
// Aim for short natural replies (~18 graphemes); length is not a delivery gate.
// Preserve complete facts, URLs and commands. Both length and send count are advisory.
const MAX_BODY = 18;
const MAX_BUBBLES = Infinity;
const deliveryPolicy = require('./reply-delivery-policy.json');
const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const knownFaces = [
  '(๑•̀ㅂ•́)و✧',
  '(◍•ᴗ•◍)',
  '(๑´ㅂ`๑)',
  '(⁄ ⁄•⁄ω⁄•⁄ ⁄)',
  '(๑•́ ₃ •̀๑)',
  '(*/ω＼*)',
  'ฅ^•ﻌ•^ฅ',
  '(=^･ω･^=)',
  '(๑•́ ₃ •̀๑)♡',
  '(๑˃̵ᴗ˂̵)و',
  '(¬_¬)',
  '(´･_･`)',
  '(๑>◡<๑)',
  '(ﾟДﾟ*)',
];
const escaped = knownFaces
  .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .sort((a, b) => b.length - a.length);
const faceSource = `(?:${escaped.join('|')}|[（(][^\\p{Script=Han}A-Za-z0-9\n（）()]{1,35}[）)]|(?:\\^[_﹏.ω]\\^|T[_﹏.]T|>[_.﹏]<))`;
const faces = () => new RegExp(faceSource, 'gu');
function bodyLength(value) {
  const body = String(value || '')
    .replace(faces(), '')
    .replace(
      /\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u200d\ufe0e\ufe0f\u20e3]|\p{Emoji_Modifier}|[\p{P}\p{S}]/gu,
      ''
    )
    .replace(/\s/g, '');
  return [...segmenter.segment(body)].length;
}
function protectedTokens(value) {
  // Never split a URL, inline code, face or command/placeholder in half.
  const atomic = new RegExp(__lang('m_06e5375479b2', [faceSource]), 'gu');
  const tokens = [];
  let end = 0;
  for (const m of value.matchAll(atomic)) {
    tokens.push(...[...segmenter.segment(value.slice(end, m.index))].map((x) => x.segment), m[0]);
    end = m.index + m[0].length;
  }
  tokens.push(...[...segmenter.segment(value.slice(end))].map((x) => x.segment));
  return tokens;
}
function splitShortBubbles(value) {
  const text = String(value || '').trim();
  if (!text) {
    return [];
  }
  return require(require('../../shared.cjs').ROOT + '/message-parts.cjs').conversationParts(text);
}
const isChat = (a) =>
  /^(?:qq_group(?::.*)?|qq_private(?::.*)?|mc_public|mc_private(?::.*)?)$/.test(a.channel);
function preferSingleReply(packets) {
  const current = (packets || []).filter(
    (p) =>
      !p.isNotice &&
      !p.is_notice &&
      !p.isEvent &&
      !p.is_event &&
      !/^\[图片:[^\]]*\]$/.test(String(p.message || ''))
  );
  if (current.length !== 1) {
    return false;
  }
  const text = String(current[0].current_text ?? current[0].message ?? '');
  if (
    /(?:基岩|bedrock|Geyser|PE).{0,12}(?:端口|port)|(?:端口|port).{0,12}(?:基岩|bedrock|Geyser|PE)/i.test(
      text
    ) &&
    !/报错|进不去|连不上|怎么连|如何连|流程|步骤/.test(text)
  ) {
    return true;
  }
  if (
    /怎么|如何|步骤|流程|教我|区别|合成|配置|排查|报错|怎么办|领地|圈地|放假人|在线|诊断|运营商|入口|TPS|MSPT/i.test(
      text
    )
  ) {
    return false;
  }
  if (/(?:只(?:发|回|用|要)|合(?:成|并成)).{0,5}(?:一条|一句)|原样|逐字|不要拆|别拆/.test(text)) {
    return true;
  }
  return /^(?:谢谢|谢啦|知道了|懂了|晚安|早安|早上好|晚上好|辛苦|在不|在吗|awa)[!！?？~～。，,\s]*$/iu.test(
    text
  );
}
function planShortActions(actions, options = {}) {
  const result = [];
  let count = 0;
  const seen = new Set();
  for (const action of actions) {
    if (!isChat(action)) {
      result.push(action);
      seen.clear();
      continue;
    }
    const key =
      action.channel +
      '\0' +
      String(action.message || '')
        .trim()
        .replace(/\s+/g, ' ');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const chunks = options.preferSingle
      ? [String(action.message || '').trim()].filter(Boolean)
      : splitShortBubbles(action.message);
    for (const chunk of chunks) {
      result.push({ ...action, message: chunk });
      count++;
    }
  }
  const chats = result.filter(isChat);
  const oneChannel = new Set(chats.map((a) => a.channel)).size === 1;
  // Strip contradictory "光@不说话/艾特我不说话" bubbles when a substantive reply is already present in the same turn.
  if (chats.length > 1) {
    const bareComplaintRe =
      /(?:光|只|干嘛|怎么)?\s*(?:[@＠]|艾特)\s*(?:我|本姑娘|小可)?\s*(?:却|又)?\s*(?:不说话|不出声|不吱声|干嘛|不讲)/u;
    const nonComplaintChats = chats.filter((a) => !bareComplaintRe.test(a.message));
    if (nonComplaintChats.length > 0 && nonComplaintChats.length < chats.length) {
      for (let i = result.length - 1; i >= 0; i--) {
        if (isChat(result[i]) && bareComplaintRe.test(result[i].message)) {
          result.splice(i, 1);
        }
      }
    }
  }
  // For low-value childish gags (pudding spam, bot tease, etc.), cap at 1 single casual bubble per target channel so CoreNyan never over-invests!
  if (options.maxBubblesPerTarget === 1 && chats.length > 1) {
    const mergedByChan = new Map();
    const capped = [];
    for (const item of result) {
      if (!isChat(item)) {
        capped.push(item);
        continue;
      }
      if (!mergedByChan.has(item.channel)) {
        const clone = { ...item };
        mergedByChan.set(item.channel, clone);
        capped.push(clone);
      } else {
        const prev = mergedByChan.get(item.channel);
        if (prev.message.length < 28) {
          const sep = /[！!？?~～)）✧♡]$/.test(prev.message) ? ' ' : '，';
          prev.message = `${prev.message}${sep}${item.message}`;
        }
      }
    }
    return { ok: true, actions: capped, count: capped.filter(isChat).length };
  }
  // A short single question gets one coherent message; do not truncate any content or cross action/recipient boundaries.
  if (
    options.preferSingle &&
    chats.length > 1 &&
    oneChannel &&
    result.every(isChat) &&
    chats.reduce((s, a) => s + a.message.length, 0) <= deliveryPolicy.singleReplyMergeMaxLength
  ) {
    const first = chats[0];
    return {
      ok: true,
      actions: [{ ...first, message: chats.map((a) => a.message).join('\n') }],
      count: 1,
    };
  }
  return { ok: true, actions: result, count: result.filter(isChat).length };
}
function validateShortRewrite(value, original, resolveChannel = (channel) => channel) {
  if (
    typeof value !== 'string' ||
    /\[IGNORE\]|\[\s*TOOL\b|<\/?(?:MEMORY|MEMO|BOND)\b/i.test(value)
  ) {
    return null;
  }
  const blocks = [...value.matchAll(/\[SEND:([a-zA-Z0-9_:\-]+)\]([\s\S]*?)\[\/SEND\]/g)];
  let rest = value;
  const actions = [];
  const channels = new Set(original.filter(isChat).map((a) => resolveChannel(a.channel)));
  for (const m of blocks) {
    if (
      !resolveChannel(m[1]) ||
      !channels.has(resolveChannel(m[1])) ||
      !m[2].trim() ||
      /\[\s*\/?\s*(?:SEND|CHANNEL|TOOL)\b/.test(m[2])
    ) {
      return null;
    }
    actions.push({ channel: m[1], message: m[2].trim() });
    rest = rest.replace(m[0], '');
  }
  if (
    rest.trim() ||
    channels.size !== new Set(actions.map((a) => resolveChannel(a.channel))).size
  ) {
    return null;
  }
  for (const channel of channels) {
    const before = original
      .filter((a) => resolveChannel(a.channel) === channel)
      .map((a) => a.message)
      .join('\n');
    const after = actions
      .filter((a) => resolveChannel(a.channel) === channel)
      .map((a) => a.message)
      .join('\n');
    const commands = protectedTokens(before).filter((t) => /^\/[A-Za-z]|^https?:\/\//.test(t));
    if (commands.some((t) => !after.includes(t))) {
      return null;
    }
    const numbers = new Set(before.match(/\d+(?:\.\d+)?/g) || []);
    const rewrittenNumbers = new Set(after.match(/\d+(?:\.\d+)?/g) || []);
    if (
      [...rewrittenNumbers].some((n) => !numbers.has(n)) ||
      [...numbers].some((n) => !rewrittenNumbers.has(n))
    ) {
      return null;
    }
  }
  const planned = planShortActions(actions);
  return planned.ok ? planned.actions : null;
}
module.exports = {
  MAX_BODY,
  MAX_BUBBLES,
  bodyLength,
  splitShortBubbles,
  planShortActions,
  validateShortRewrite,
  isChat,
  preferSingleReply,
};
