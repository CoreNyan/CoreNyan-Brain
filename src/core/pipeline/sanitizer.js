const __lang = require('../../shared.cjs').language('corenyan-brain');
const { hasLeakedToolSyntax, hasTextToolSyntax } = require('../../client/llm/tool-protocol.cjs');
const { hasIgnoreSignal } = require(require('../../shared.cjs').ROOT + '/reply-control.cjs');
const { log } = require('../../utils/logger');

// Reserved internal identity fields/headings, including partial fragments after chunking.
// Do not reject arbitrary JSON: players can legitimately ask about plugin configuration.
function containsInternalContext(text) {
  return (
    hasLeakedToolSyntax(text) ||
    /<\/?runtime-turn\b/i.test(String(text || '')) ||
    /内部历史对象索引|【本轮问题边界】|仅供判断，禁止复述到回复|历史回复归属|当前发言账号JSON|当前发言账号与历史归属|只说明旧回复对象|不是当前发言人或本轮授权|unknown-legacy-recipient|legacy-explicit-route-not-delivery-proof|<\/?ds_safety\b|<\/?(?:think|thinking|reasoning|thought)\b|\[用户未成年\]\s*(?:是|否)|(?:\[分类\][^\n]*\[判定\])|模型回答仅涉及|\[规则\]无|["'`]?(?:transportKey|relationshipKey|selectedSpeaker|currentSpeakers|harassmentFacts|ordinaryChatMayNumberWarnings|confirmedWarnings|identityBinding|deliveryVerified|reply_to_json|historyIndex|sourceMessageId)["'`]?\s*[:：=]/iu.test(
      String(text || '')
    )
  );
}

function cleanOutgoingMessage(text) {
  if (!text || hasIgnoreSignal(text)) {
    return '';
  }
  if (hasLeakedToolSyntax(text) || hasTextToolSyntax(text)) {
    log(__lang('m_a7198d4b1101'));
    return '';
  }
  let cleaned = text
    .replace(/<ds_safety\b[^>]*>[\s\S]*?<\/ds_safety>\s*(?:Safe|Unsafe)?/gi, '')
    .replace(/<\/?ds_safety\b[^>]*>\s*(?:Safe|Unsafe)?/gi, '')
    .replace(
      /<(?:think|thinking|reasoning|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|reasoning|thought)>/gi,
      ''
    )
    .replace(/<\/?(?:think|thinking|reasoning|thought)\b[^>]*>/gi, '')
    .replace(/<toolcall>[\s\S]*?<\/toolcall>/gi, '')
    .replace(/<toolcall>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool_call>[\s\S]*?<\/toolcall>/gi, '')
    .replace(/<\/?toolcall>/gi, '')
    .replace(/<\/?tool_call>/gi, '')
    .replace(/<｜{1,2}DSML｜{1,2}[\s\S]*?<\/｜{1,2}DSML｜{1,2}[^>]*>/gi, '')
    .replace(/<｜{1,2}DSML｜{1,2}[\s\S]*$/gi, '')
    .replace(/\[\s*\/?\s*SEND(?:\s*[:：][^\]]*)?\s*\]/gi, '')
    .replace(/\[\s*\/?\s*CHANNEL(?:\s*[:：][^\]]*)?\s*\]/gi, '')
    .replace(/<\/?(?:BOND|MEMORY|MEMO)[^>]*>/gi, '')
    .trim();

  if (containsInternalContext(cleaned)) {
    log(__lang('m_3fa84a59c441'));
    return '';
  }

  // 严禁模型把纯 JSON 工具调用代码块当作文本直接往群里发
  if (
    /^\s*\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*\{[\s\S]*?\}\s*\}\s*$/i.test(cleaned)
  ) {
    log(__lang('m_345b552d14f5', [cleaned.slice(0, 50)]));
    return '';
  }

  // 严厉防护：大模型网络超时降级重试时，偶尔会将上下文里的玩家消息原型直接作为回复鹦鹉学舌吐出
  // 例如："[高橋虹子 (QQ:2292283809)]: 咋不说" 或 "[玩家名]: xxx"
  if (/^\[[^\]]+(?:\(QQ:\d+\)|\(MC玩家\)|\(【服主大人[^\]]*\)):?\s*\]\s*[:：]?/i.test(cleaned)) {
    log(__lang('m_b4da5d75ed1f', [cleaned.slice(0, 50)]));
    return '';
  }

  // 清洗由于网络传输或未知原因产生的 UTF-8 乱码占位符 (U+FFFD)
  cleaned = cleaned.replace(/\uFFFD+/g, '');

  return require('../agent/conversation-time.cjs').stripMetadata(cleaned);
}

function stripMarkdown(text) {
  if (!text) {
    return '';
  }
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/^\s*>\s?/gm, '');
}

module.exports = {
  cleanOutgoingMessage,
  containsInternalContext,
  stripMarkdown,
};
