const __prompt = require('../prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const { positiveId, isRealGroupPacket } = require('../moderation/targets');
function sourceId(packet) {
  const value = String(packet?.message_id ?? '');
  return /^-?[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? value : null;
}
function standaloneGreeting(packets = []) {
  const current = packets.filter((p) => !p.isEvent && !p.is_event && !p.isNotice && !p.is_notice);
  if (current.length !== 1 || current[0].reply_message_id) {
    return false;
  }
  const body = require('../intent/audience')
    .audience(current[0])
    .body.replace(
      /\[CQ:at,[^\]]*\]|[@＠]\s*(?:小可|可可|CoreNyan|3055581141)|^(?:小可|可可|CoreNyan)[，,：:\s]*/gi,
      ''
    )
    .trim();
  return /^(?:hi|hello|hey|你好|嗨|哈喽|在吗|在不在|早安|早上好|中午好|下午好|晚上好|晚安|早)[!！?？~～。，,\s]*$/iu.test(
    body
  );
}
function greetingTopicIssue(reply, packets) {
  return standaloneGreeting(packets) &&
    /种子|\bseed\b|get_world_seed|\/res\b|inspect_config|create_ticket|\/seed|端口\s*\d|19132|25566/i.test(
      String(reply || '')
    )
    ? 'STALE_TOPIC_ON_GREETING'
    : '';
}
function isDistinctSeriousQuestion(packet) {
  const raw = String(packet?.current_text ?? packet?.message ?? '')
    .replace(/^\[回复 @[\s\S]*?\]\s*/, '')
    .replace(/\[图片:[^\]]*\]/g, '')
    .trim();
  if (!raw || raw.length < 4) {
    return false;
  }
  return /(?:怎么|如何|为什么|为啥|在哪|哪里|多少|能不能|可以吗|报错|进不去|连不上|崩了|卡死|圈地|领地|认领|区块|刷新|重置|私聊|私信|假人|公会|皮肤|正版|离线|绑定|地址|端口|种子|指令|命令)/i.test(
    raw
  );
}
function renderReplyFocus(packets, selectedPacket) {
  const bareAtRe =
    /^(?:\[CQ:at,[^\]]*\]|[@＠]\s*(?:小可小可|小可|可可|CoreNyan|3055581141)|(?:小可小可|小可|可可|CoreNyan))[，,。！？!?~～：:\s]*$/iu;
  const realRows = packets.filter((p) => !p.isNotice && !p.is_notice && !p.isEvent && !p.is_event);
  const hasSubstantiveBySender = new Set(
    realRows
      .filter(
        (p) =>
          !bareAtRe.test(
            String(p.current_text ?? p.message ?? '')
              .replace(/^\[回复 @[\s\S]*?\]\s*/, '')
              .trim()
          )
      )
      .map((p) => String(p.userId || p.sender_uuid || p.mcName || p.nickname || ''))
  );
  const rows = realRows
    .filter((p) => {
      const sid = String(p.userId || p.sender_uuid || p.mcName || p.nickname || '');
      const isBare = bareAtRe.test(
        String(p.current_text ?? p.message ?? '')
          .replace(/^\[回复 @[\s\S]*?\]\s*/, '')
          .trim()
      );
      return !(isBare && hasSubstantiveBySender.has(sid));
    })
    .map((p) => ({
      sourceMessageId: sourceId(p),
      senderId: String(p.userId || p.sender_uuid || p.mcName || p.nickname || ''),
      question: String(p.message || '').slice(0, 1600),
      selected: p === selectedPacket,
    }));
  const seriousCount = realRows.filter(isDistinctSeriousQuestion).length;
  return (
    require('../prompt/templates.cjs').render('chat/current-question.txt') +
    require('../prompt/templates.cjs').render('chat/mention-followup.txt') +
    require('../prompt/templates.cjs').render('chat/burst-replies.txt') +
    require('../prompt/templates.cjs').render('chat/repeated-jokes.txt') +
    ((selectedPacket?.isQq || selectedPacket?.platform === 'qq') && !selectedPacket?.isPrivate
      ? seriousCount >= 2
        ? __prompt('m_dc44df77518b')
        : __prompt('m_b1113f61f5fd')
      : __prompt('m_729b7f7f68a0')) +
    JSON.stringify(rows)
  );
}
function validateReplySources(reply, packets, selectedPacket, groupId) {
  const bareAtRe =
    /^(?:\[CQ:at,[^\]]*\]|[@＠]\s*(?:小可小可|小可|可可|CoreNyan|3055581141)|(?:小可小可|小可|可可|CoreNyan))[，,。！？!?~～：:\s]*$/iu;
  const blocks = [
    ...String(reply).matchAll(/\[SEND:(qq_group[^\]]*)\]([\s\S]*?)(?:\[\/SEND\]|(?=\[SEND:)|$)/gi),
  ];
  const real = packets.filter((p) => isRealGroupPacket(p, groupId));
  const substantiveReal = real.filter(
    (p) =>
      !bareAtRe.test(
        String(p.current_text ?? p.message ?? '')
          .replace(/^\[回复 @[\s\S]*?\]\s*/, '')
          .trim()
      )
  );
  const effectiveReal = substantiveReal.length > 0 ? substantiveReal : real;
  const counts = new Map();
  const seriousCounts = new Map();
  for (const p of effectiveReal) {
    const uid = String(p.userId ?? p.user_id);
    counts.set(uid, (counts.get(uid) || 0) + 1);
    if (isDistinctSeriousQuestion(p)) {
      seriousCounts.set(uid, (seriousCounts.get(uid) || 0) + 1);
    }
  }
  const selectedId = String(selectedPacket?.userId ?? selectedPacket?.user_id ?? '');
  if (!blocks.length) {
    if (/\[CHANNEL:qq_group/i.test(String(reply))) {
      return false;
    }
    const actionOnly =
      String(reply)
        .replace(
          /\[SEND:(?:action:[^\]]+|qq_card:[^\]]+|qq_ban:[^\]]+|qq_poke:[^\]]+)\][\s\S]*?(?:\[\/SEND\]|(?=\[SEND:)|$)/gi,
          ''
        )
        .trim() === '';
    return (
      actionOnly || (counts.get(selectedId) || 0) <= 1 || (seriousCounts.get(selectedId) || 0) <= 1
    );
  }
  for (const [, channel] of blocks) {
    const exact = channel.match(/^qq_group:([1-9]\d*):reply:(-?[1-9]\d*)$/);
    if (exact) {
      if (
        !real.some((p) => String(p.userId ?? p.user_id) === exact[1] && sourceId(p) === exact[2])
      ) {
        return false;
      }
      continue;
    }
    const parts = channel.split(':');
    const user =
      parts.length === 3
        ? parts[2]
        : parts[1] && parts[1] !== positiveId(groupId)
          ? parts[1]
          : selectedId;
    if ((counts.get(user) || 0) > 1 && (seriousCounts.get(user) || 0) > 1) {
      return false;
    }
  }
  return true;
}
function validateSourceRepair(reply, packets, selectedPacket, groupId) {
  if (
    typeof reply !== 'string' ||
    !reply.trim() ||
    /\[IGNORE\]|\[\s*TOOL\b|<(?:MEMORY|MEMO|BOND)\b/i.test(reply)
  ) {
    return false;
  }
  const blocks = [
    ...reply.matchAll(/\[SEND:(qq_group(?::[a-zA-Z0-9_:\-]+)?)\]([\s\S]*?)\[\/SEND\]/g),
  ];
  if (!blocks.length) {
    return false;
  }
  let rest = reply;
  const { resolveGroupReplyTarget } = require('../moderation/targets');
  for (const block of blocks) {
    if (
      !block[2].trim() ||
      /\[\s*\/?\s*(?:SEND|CHANNEL)\b/i.test(block[2]) ||
      !resolveGroupReplyTarget({ channel: block[1], packets, selectedPacket, groupId })
    ) {
      return false;
    }
    rest = rest.replace(block[0], '');
  }
  return !rest.trim() && validateReplySources(reply, packets, selectedPacket, groupId);
}
function toolFollowup(toolName, toolResult, question, focus) {
  return (
    __prompt('m_55c11f16d1e7', [toolName, toolResult, focus, question]) +
    require('../prompt/templates.cjs').render('chat/natural-reply.txt') +
    require('../prompt/templates.cjs').render('chat/fact-reply.txt')
  );
}
function splitReplyBubbles(text) {
  // Do not split or discard complete wording just to satisfy a style suggestion.
  return require('./short-reply').splitShortBubbles(text) || [];
}
module.exports = {
  standaloneGreeting,
  greetingTopicIssue,
  sourceId,
  renderReplyFocus,
  validateReplySources,
  validateSourceRepair,
  toolFollowup,
  splitReplyBubbles,
};
