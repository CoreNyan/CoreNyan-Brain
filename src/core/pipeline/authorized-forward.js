'use strict';
const { accountFacts } = require('./conversation-identity');
// Only an explicit current private request with a literal destination AND body creates a capability.
// No nicknames, historical instructions, vague 'send to the group', or owner fallback.
function qqPrivateRequest(input) {
  let match = String(input || '')
    .trim()
    .match(
      /(?:QQ\s*私信|QQ\s*私聊|发QQ|发到QQ)\s*(?:发给|给)?\s*(我|[1-9]\d{4,11})\s*(?:说|发送|内容)?\s*[:：]\s*([^\n]+)$/i
    );
  if (!match) {
    match = String(input || '')
      .trim()
      .match(
        /^(?:(?:小可|CoreNyan)[，,：:\s]*)?(?:请\s*)?QQ\s*私(?:信|聊)\s*(?:发给|给)?\s*(我|[1-9]\d{4,11})\s*(?:发送|回|发)\s*(?:个|一句|一条)?\s*([^\n]+)$/i
      );
  }
  if (!match || /(?:别|不要|不许|禁止|不能|勿|不准).{0,16}(?:发|通知|转|私信|私聊)/.test(input)) {
    return null;
  }
  let text = match[2].trim();
  const quotes = { '“': '”', '「': '」', '『': '』', '"': '"', "'": "'" };
  if (Object.hasOwn(quotes, text[0])) {
    if (!text.endsWith(quotes[text[0]]) || text.length < 3) {
      return null;
    }
    text = text.slice(1, -1);
  }
  return text.trim() ? { recipient: match[1], text } : null;
}
function authorizedForward(packet, config = {}) {
  if (!packet?.isPrivate || packet.isNotice || packet.is_event || packet.isEvent) {
    return null;
  }
  const input = String(packet.message || '').trim();
  if (/(?:别|不要|不许|禁止|不能|勿|不准).{0,16}(?:发|通知|转)/.test(input)) {
    return null;
  }
  const owner = accountFacts(packet).role === 'owner';
  const group = input.match(
    /(?:发到|发去|发给|转发到|通知)\s*(?:QQ\s*)?群\s*([1-9]\d{4,11})\s*(?:里)?\s*(?:说|发送|内容)?\s*[:：]\s*([^\n]+)$/i
  );
  if (group && owner && Object.hasOwn(config.qq?.groups || {}, group[1])) {
    return {
      kind: 'group',
      target: group[1],
      text: group[2].trim(),
      channel: `qq_forward_group:${group[1]}`,
    };
  }
  const privateMessage = qqPrivateRequest(input);
  if (!privateMessage) {
    return null;
  }
  const { text } = privateMessage;
  const binding = packet.conversationBinding || {};
  const ownQq = packet.isQq
    ? String(packet.userId || '')
    : binding.status === 'bound' && binding.verified === true && binding.source === 'account'
      ? String(binding.qq || '')
      : '';
  const target = privateMessage.recipient === '我' ? ownQq : privateMessage.recipient;
  if (!/^[1-9]\d{4,11}$/.test(target) || (!owner && target !== ownQq)) {
    return null;
  }
  return { kind: 'private', target, text, channel: `qq_forward_private:${target}` };
}
function matchesForward(action, capability) {
  return (
    !!capability &&
    action.channel === capability.channel &&
    action.message.trim() === capability.text &&
    capability.text.length <= 1500 &&
    !/\[CQ:|\[\s*\/?\s*(?:SEND|TOOL|CHANNEL)\b|<\/?(?:MEMORY|MEMO|BOND)\b/i.test(capability.text)
  );
}
module.exports = { authorizedForward, matchesForward, qqPrivateRequest };
