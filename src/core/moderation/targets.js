'use strict';

// These functions are pure: no identity lookup, history, Redis, or moderation side effects.
function positiveId(value) {
  const text = String(value ?? '');
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
}
function isRealGroupPacket(packet, groupId) {
  return (
    !!packet &&
    (packet.isQq === true || packet.platform === 'qq') &&
    !packet.isPrivate &&
    !packet.is_private &&
    packet.message_type !== 'private' &&
    !packet.isNotice &&
    !packet.is_notice &&
    !packet.is_event &&
    !packet.isEvent &&
    positiveId(packet.groupId ?? packet.group_id) === positiveId(groupId) &&
    positiveId(packet.userId ?? packet.user_id) !== null
  );
}
function senderId(packet) {
  return positiveId(packet?.userId ?? packet?.user_id);
}
function messageId(value) {
  const text = String(value ?? '');
  return /^-?[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
}
function isPrivileged(packet) {
  return (
    packet?.isOwner === true ||
    packet?.isAdmin === true ||
    packet?.sender?.role === 'owner' ||
    packet?.sender?.role === 'admin'
  );
}
function resolveGroupReplyTarget({ channel, packets = [], selectedPacket, groupId } = {}) {
  const group = positiveId(groupId);
  const exact = String(channel).match(/^qq_group:([1-9]\d*):reply:(-?[1-9]\d*)$/);
  if (!group || (!exact && !/^qq_group(?::[1-9]\d*){0,2}$/.test(String(channel)))) {
    return null;
  }
  const real = packets.filter((p) => isRealGroupPacket(p, group));
  if (exact) {
    if (!messageId(exact[2])) {
      return null;
    }
    const packet = real.find(
      (p) => senderId(p) === exact[1] && messageId(p.message_id) === messageId(exact[2])
    );
    return packet ? { userId: exact[1], messageId: messageId(packet.message_id), packet } : null;
  }
  const parts = String(channel).split(':');
  // Unambiguous legacy form: both explicit group and current sender must match.
  // Never default a foreign group or quoted/history-only sender to this batch.
  if (parts.length === 3 && parts[1] !== group) {
    return null;
  }
  const suffix = parts.length === 3 ? parts[2] : parts[1] || null;
  const id =
    suffix && suffix !== group
      ? suffix
      : real.includes(selectedPacket)
        ? senderId(selectedPacket)
        : null;
  if (!id) {
    return null;
  }
  const owned = real.filter((p) => senderId(p) === id);
  if (!owned.length) {
    return null;
  }
  // Never inherit another sender's message_id when this sender has no usable ID.
  const packet = owned.includes(selectedPacket)
    ? selectedPacket
    : owned.length === 1
      ? owned[0]
      : null;
  // With multiple questions, never infer a source by text length/recency or another sender's ID.
  if (!packet) {
    return null;
  }
  return { userId: id, messageId: messageId(packet.message_id) || 0, packet };
}
function parseBanAuthorization(text) {
  // A deliberately narrow, complete command. Quoted, negated and historical text is not authorization.
  const match = String(text || '')
    .trim()
    .match(/^(?:禁言\s+([1-9]\d*)\s+(\d+)\s*秒|\/ban\s+([1-9]\d*)\s+(\d+))$/);
  if (!match) {
    return null;
  }
  const targetId = positiveId(match[1] || match[3]);
  const duration = Number(match[2] || match[4]);
  return targetId && Number.isSafeInteger(duration) && duration >= 1 && duration <= 2505600
    ? { targetId, duration }
    : null;
}
function authorizeBanAction({
  channel,
  packets = [],
  groupId,
  isPrivate,
  isQq,
  protectedIds = [],
} = {}) {
  const reject = (reason) => ({ allowed: false, reason });
  const match = String(channel || '').match(/^(?:action:ban:|qq_ban:)([1-9]\d*):(\d+)$/);
  if (!isQq || isPrivate || !positiveId(groupId)) {
    return reject('NOT_CURRENT_GROUP');
  }
  if (!match || !positiveId(match[1])) {
    return reject('EXACT_TARGET_AND_DURATION_REQUIRED');
  }
  const targetId = match[1];
  const duration = Number(match[2]);
  // Zero is not clamped into a new ban. Unmute requires a separate explicit workflow.
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 2505600) {
    return reject('INVALID_DURATION');
  }
  const real = packets.filter((p) => isRealGroupPacket(p, groupId));
  const targetPackets = real.filter((p) => senderId(p) === targetId);
  if (!targetPackets.length) {
    return reject('TARGET_NOT_CURRENT_ELIGIBLE_SENDER');
  }
  const protectedSet = new Set(protectedIds.map(positiveId).filter(Boolean));
  if (protectedSet.has(targetId) || targetPackets.some(isPrivileged)) {
    return reject('PROTECTED_TARGET');
  }
  const authorizer = real.find((p) => {
    if (!isPrivileged(p) || senderId(p) === targetId || !messageId(p.message_id)) {
      return false;
    }
    const command = parseBanAuthorization(p.message);
    return command?.targetId === targetId && command.duration === duration;
  });
  if (!authorizer) {
    return reject('NO_CURRENT_EXACT_ADMIN_AUTHORIZATION');
  }
  return {
    allowed: true,
    groupId: positiveId(groupId),
    userId: targetId,
    duration,
    authorizationMessageId: messageId(authorizer.message_id),
    authorizerId: senderId(authorizer),
  };
}
module.exports = {
  positiveId,
  isRealGroupPacket,
  resolveGroupReplyTarget,
  parseBanAuthorization,
  authorizeBanAction,
};
