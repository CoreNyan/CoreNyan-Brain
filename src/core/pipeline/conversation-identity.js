const __prompt = require('../prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const language = require('../prompt/templates.cjs').catalog('conversation-identity');
const { decision } = require('../affection/harassment');
const { containsInternalContext } = require('./sanitizer');
const clean = (value, max = 160) => String(value ?? '').slice(0, max);
const OWNER_QQS = new Set(require('../../shared.cjs').config().identity.ownerIds);
function accountFacts(packet) {
  const qq = packet.isQq || packet.platform === 'qq';
  const id = String(qq ? (packet.userId ?? packet.user_id ?? '') : packet.sender_uuid || '');
  const binding = packet.conversationBinding || {};
  const verified =
    binding.status === 'bound' && binding.verified === true && binding.source === 'account';
  const currentMcName = String(packet.mcName || packet.sender_name || '');
  const owner = qq
    ? OWNER_QQS.has(id)
    : verified &&
      binding.players?.includes(currentMcName) &&
      (OWNER_QQS.has(String(binding.qq || '')) ||
        (String(binding.accountId) === '1' && currentMcName === 'LynnH_Ma'));
  return {
    role: owner ? 'owner' : 'player',
    source: owner ? (qq ? 'configured-owner-qq' : 'account') : 'current-transport',
    ...(owner ? { knownAs: __prompt('m_322fa86a6da7'), preferredAddress: 'LynnH' } : {}),
    crossPlatformBinding: verified ? 'verified' : binding.status || 'unknown',
    transportKnown: !!id,
    familiarity: __prompt('m_d32058e44fcc'),
  };
}
function modelBinding(packet) {
  const b = packet.conversationBinding || {};
  const verified = b.status === 'bound' && b.verified === true && b.source === 'account';
  // The language model needs current capabilities, not database/OAuth implementation details.
  return {
    accountVerified: verified,
    players: verified ? b.players || [] : [],
    qqDelivery:
      verified && /^[1-9]\d{4,11}$/.test(String(b.qq || '')) ? 'available' : 'unavailable',
    ...(verified && b.qqBindingStatus === 'oauth-only' ? { qqAccountLinked: true } : {}),
  };
}
function speaker(packet) {
  const qq = packet.isQq || packet.platform === 'qq';
  const id = qq
    ? (packet.userId ?? packet.user_id)
    : packet.sender_uuid || packet.mcName || packet.sender_name || packet.nickname;
  return {
    transportKey: `${qq ? 'qq' : 'mc'}:${clean(id)}`,
    platform: qq ? 'qq' : 'mc',
    senderId: clean(id),
    displayName: clean(packet.nickname, 120),
    isOwner: accountFacts(packet).role === 'owner',
    relationshipKey: packet.relationshipTargetId || null,
    accountFacts: accountFacts(packet),
    identityBinding: modelBinding(packet),
  };
}
function buildSpeakerContext(packets, selectedPacket, at = Date.now()) {
  const current = new Map();
  for (const packet of packets) {
    if (packet.isNotice || packet.is_notice || packet.is_event || packet.isEvent) {
      continue;
    }
    const entry = speaker(packet);
    let item = current.get(entry.transportKey);
    if (!item) {
      const gate = decision(packet.relationshipProfile?.behavior?.harassment, at);
      item = {
        ...entry,
        harassmentFacts: {
          active: gate.active,
          confirmedWarnings: gate.warningsSent,
          attempts: gate.warningAttempts,
          action: gate.action,
          ordinaryChatMayNumberWarnings: false,
        },
        messages: [],
      };
      current.set(entry.transportKey, item);
    }
    item.messages.push({
      messageId: packet.message_id == null ? null : clean(packet.message_id),
      text: clean(packet.message, 1200),
    });
  }
  return {
    selectedSpeaker: selectedPacket ? speaker(selectedPacket) : null,
    currentSpeakers: [...current.values()],
  };
}
function renderSpeakerContext(packets, selectedPacket, at) {
  return language.contract + JSON.stringify(buildSpeakerContext(packets, selectedPacket, at));
}
function historyAssistant(text, packet) {
  const target = speaker(packet);
  return {
    role: 'assistant',
    content: clean(text, 12000),
    replyTo: {
      transportKey: target.transportKey,
      platform: target.platform,
      senderId: target.senderId,
      messageId: packet.message_id == null ? null : clean(packet.message_id),
      displayName: target.displayName,
    },
  };
}
function visibleHistory(history = []) {
  // Quarantine all fragments of a contaminated generated turn, without rewriting DB evidence.
  const turnKey = (row) =>
    row.replyTo?.platform && row.replyTo?.senderId && row.replyTo?.messageId
      ? JSON.stringify([row.replyTo.platform, row.replyTo.senderId, row.replyTo.messageId])
      : null;
  const contaminated = new Set(
    history
      .filter((row) => row.role === 'assistant' && containsInternalContext(row.content))
      .map(turnKey)
      .filter(Boolean)
  );
  return history.filter(
    (row) =>
      row.role !== 'assistant' ||
      (!containsInternalContext(row.content) && !contaminated.has(turnKey(row)))
  );
}
function forModelHistory(history = []) {
  // Assistant content is speech only. Never append internal metadata to an assistant example.
  return visibleHistory(history).map((row) => ({
    role: row.role,
    content: require('../agent/conversation-time.cjs').stamp(row.content, row.created),
  }));
}
function renderHistoryAttribution(history = []) {
  const rows = visibleHistory(history);
  const entries = rows.flatMap((row, index) =>
    row.role === 'assistant'
      ? [
          {
            historyIndex: index,
            recipient: row.replyTo
              ? `${clean(row.replyTo.platform, 8)}:${clean(row.replyTo.senderId, 50)}`
              : __prompt('m_a4ddfc069953'),
            messageId: row.replyTo?.messageId || null,
          },
        ]
      : []
  );
  return __prompt('m_e5ef292c437b', [JSON.stringify(entries)]);
}
function hasUnownedWarning(text) {
  return new RegExp(language.numberedWarningPattern, 'u').test(String(text || ''));
}
function identityContradiction(reply, packets, selectedPacket, groupId) {
  const blocks = [
    ...String(reply || '').matchAll(/\[SEND:([^\]]+)\]([\s\S]*?)(?:\[\/SEND\]|(?=\[SEND:)|$)/gi),
  ];
  const targets = blocks.length
    ? blocks.map(([, channel, text]) => ({
        text,
        packet: channel.startsWith('qq_group')
          ? require('../moderation/targets').resolveGroupReplyTarget({
              channel,
              packets,
              selectedPacket,
              groupId,
            })?.packet
          : null,
      }))
    : [{ text: String(reply || ''), packet: selectedPacket }];
  for (const { text, packet } of targets) {
    if (!packet) {
      continue;
    }
    const owner = accountFacts(packet).role === 'owner';
    if (
      owner &&
      /(?:不认识你|你(?:是|是不是|是刚|是新).{0,6}(?:刚来|新来|哪位|谁|换.{0,3}马甲)|(?:ID|id|账号|你).{0,8}(?:眼生|陌生)|报上名号|初次见面|第一次见你)/u.test(
        text
      )
    ) {
      return 'KNOWN_OWNER_DENIED';
    }
    if (
      !owner &&
      /(?:你(?:就是|原来是|是)服主|(?:^|[\n。！!？?])\s*(?:哼[，,～~ ]*|喂喂[，,！! ]*)?(?:服主大人|主人|LynnH)[呀啊哦~～！!，,])/u.test(
        text
      )
    ) {
      return 'UNAUTHORIZED_OWNER_ADDRESS';
    }
  }
  return '';
}
module.exports = {
  visibleHistory,
  accountFacts,
  identityContradiction,
  speaker,
  buildSpeakerContext,
  renderSpeakerContext,
  historyAssistant,
  forModelHistory,
  renderHistoryAttribution,
  hasUnownedWarning,
};
