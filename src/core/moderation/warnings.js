const __channel = require('../../shared.cjs').channel;
('use strict');
const { randomUUID } = require('node:crypto');
const RESPONSE = __channel('agent:qq:warning:response');
function createWarningSender({ publish, now = Date.now, timeoutMs = 3500 } = {}) {
  const pending = new Map();
  const attempts = new Map();
  function receive(packet) {
    if (typeof packet === 'string') {
      try {
        packet = JSON.parse(packet);
      } catch {
        return false;
      }
    }
    const request = pending.get(packet?.id);
    if (!request) {
      return false;
    }
    clearTimeout(request.timer);
    pending.delete(packet.id);
    request.resolve(packet.success === true);
    return true;
  }
  function canAttempt(packet) {
    const key = packet?.harassmentWarning?.profileKey;
    return !!key && pending.size < 32 && (!attempts.has(key) || now() - attempts.get(key) >= 30000);
  }
  async function send(packet, text) {
    if (
      !packet?.isQq ||
      packet.isNotice ||
      !/^[1-9]\d{4,15}$/.test(String(packet.userId || '')) ||
      !text
    ) {
      return false;
    }
    if (!packet.isPrivate && !/^[1-9]\d{4,15}$/.test(String(packet.groupId || ''))) {
      return false;
    }
    const key = packet.harassmentWarning?.profileKey;
    if (!key || pending.size >= 32 || (attempts.has(key) && now() - attempts.get(key) < 30000)) {
      return false;
    }
    attempts.set(key, now());
    if (attempts.size > 2048) {
      attempts.delete(attempts.keys().next().value);
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve(false);
      }, timeoutMs);
      pending.set(requestId, { timer, resolve });
      const numericMessageId =
        /^-?[1-9]\d*$/.test(String(packet.message_id)) &&
        Number.isSafeInteger(Number(packet.message_id))
          ? Number(packet.message_id)
          : 0;
      try {
        const result = publish(__channel('agent:qq:outbound'), {
          target_type: packet.isPrivate ? 'private' : 'group',
          user_id: String(packet.userId),
          ...(packet.isPrivate ? {} : { group_id: String(packet.groupId) }),
          message_id: numericMessageId,
          reply: text,
          message_kind: 'harassment_warning',
          request_id: requestId,
        });
        if (result === false) {
          clearTimeout(timer);
          pending.delete(requestId);
          resolve(false);
        }
      } catch {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(false);
      }
    });
  }
  return { send, receive, canAttempt };
}
let active;
function service() {
  if (!active) {
    active = createWarningSender({
      publish: (...args) => {
        const { redisClient } = require('../../client/redis');
        if (
          !redisClient.pub ||
          redisClient.pub.destroyed ||
          redisClient.pub.readyState !== 'open'
        ) {
          return false;
        }
        return redisClient.publish(...args) !== false;
      },
    });
  }
  return active;
}
const warningSender = {
  send: (...args) => service().send(...args),
  receive: (packet) => service().receive(packet),
  canAttempt: (packet) => {
    const { redisClient } = require('../../client/redis');
    return (
      !!(redisClient.pub && !redisClient.pub.destroyed && redisClient.pub.readyState === 'open') &&
      service().canAttempt(packet)
    );
  },
};
module.exports = { createWarningSender, warningSender, RESPONSE };
