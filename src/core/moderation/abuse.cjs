'use strict';
const { randomUUID } = require('node:crypto');
const policy = {
  ...require(require('../../shared.cjs').ROOT + '/abuse-moderation.json'),
  reviewPrompt: require('../prompt/templates.cjs').catalog('abuse-moderation').reviewPrompt,
};
const pattern = new RegExp(policy.candidatePattern, 'iu');
function candidates(packets) {
  return packets.filter(
    (p) =>
      (p.isQq || p.platform === 'qq') &&
      !p.isPrivate &&
      !p.isNotice &&
      !p.is_event &&
      !p.isEvent &&
      !p.isOwner &&
      !p.isAdmin &&
      /^-?\d+$/.test(String(p.message_id || '')) &&
      (p.isAt ||
        p.is_at ||
        String(p.reply_user_id || '') === String(p.bot_uin || '-') ||
        /[@＠]?(?:小可|CoreNyan)/iu.test(p.current_text || p.message || '')) &&
      pattern.test(p.current_text ?? p.message ?? '')
  );
}
function parseDecision(text, rows) {
  let d;
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  if (d?.decision === 'allow' && d.duration === 0) {
    return d;
  }
  if (
    d?.decision !== 'mute' ||
    !policy.categories.includes(d.category) ||
    !Number.isInteger(d.duration) ||
    d.duration < policy.minSeconds ||
    d.duration > policy.maxSeconds ||
    typeof d.reason !== 'string' ||
    !d.reason.trim() ||
    d.reason.length > 200 ||
    !Array.isArray(d.evidenceIds) ||
    !d.evidenceIds.length ||
    d.evidenceIds.some((id) => !rows.some((r) => String(r.message_id) === id))
  ) {
    return null;
  }
  return d;
}
function createAbuseReviewer({ complete, redis, logger = () => {}, now = Date.now }) {
  const seen = new Map();
  const pending = new Map();
  let active = 0;
  redis.subscribe(policy.responseChannel, (p) => {
    const r = pending.get(p?.id);
    if (r) {
      clearTimeout(r.timer);
      pending.delete(p.id);
      r.resolve(p);
    }
  });
  const send = (packet) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(packet.id);
        resolve({ ok: false, error: 'MODERATION_RECEIPT_TIMEOUT' });
      }, policy.replyTimeoutMs);
      pending.set(packet.id, { resolve, timer });
      if (redis.publish(policy.requestChannel, packet) === false) {
        clearTimeout(timer);
        pending.delete(packet.id);
        resolve({ ok: false, error: 'GATEWAY_UNAVAILABLE' });
      }
    });
  async function review(packets, history = []) {
    if (!policy.enabled || active >= policy.maxConcurrent) {
      return;
    }
    const groups = new Map();
    for (const p of candidates(packets)) {
      const key = String(p.groupId) + ':' + p.userId + ':' + p.message_id;
      if (seen.has(key)) {
        continue;
      }
      seen.set(key, now());
      const target = String(p.groupId) + ':' + p.userId;
      if (!groups.has(target)) {
        groups.set(target, []);
      }
      groups.get(target).push(p);
    }
    for (const [key, at] of seen) {
      if (at < now() - policy.evidenceTtlMs) {
        seen.delete(key);
      }
    }
    while (seen.size > 1000) {
      seen.delete(seen.keys().next().value);
    }
    if (!groups.size) {
      return;
    }
    active++;
    try {
      for (const rows of [...groups.values()].slice(0, 2)) {
        const p = rows[0];
        const groupId = String(p.groupId);
        const userId = String(p.userId);
        const context = history
          .filter((r) => r.role === 'user' && String(r.content).includes('QQ:' + userId))
          .slice(-6)
          .map((r) => r.content.slice(0, 1000));
        const result = await complete(
          [
            { role: 'system', content: policy.reviewPrompt },
            {
              role: 'user',
              content: JSON.stringify({
                groupId,
                userId,
                context,
                messages: rows.map((r) => ({
                  messageId: String(r.message_id),
                  text: String(r.current_text ?? r.message).slice(0, 1800),
                })),
              }),
            },
          ],
          1,
          {
            purpose: 'abuse-review',
            maxTokens: 700,
            timeout: 20000,
            totalTimeoutMs: 30000,
            thinking: false,
            temperature: 0.1,
          }
        );
        const d = result.status === 'ok' ? parseDecision(result.text, rows) : null;
        if (!d) {
          logger('[ABUSE] review unavailable or invalid; no punishment');
          continue;
        }
        if (d.decision !== 'mute') {
          logger('[ABUSE] decision=allow');
          continue;
        }
        const outcome = await send({
          message_kind: policy.messageKind,
          id: randomUUID(),
          group_id: groupId,
          user_id: userId,
          decision: d,
          createdAt: now(),
        });
        logger(
          '[ABUSE] decision=mute duration=' +
            d.duration +
            ' confirmed=' +
            (outcome.confirmed === true) +
            ' status=' +
            (outcome.error || outcome.status || 'unknown')
        );
      }
    } catch {
      logger('[ABUSE] review failed; no confirmed punishment');
    } finally {
      active--;
    }
  }
  return { review };
}
let service;
function review(packets, history) {
  if (!service) {
    service = createAbuseReviewer({
      complete: (...a) => require('../../client/llm').completeLlmResult(...a),
      redis: require('../../client/redis').redisClient,
      logger: require('../../utils/logger').log,
    });
  }
  return service.review(packets, history);
}
module.exports = { candidates, parseDecision, createAbuseReviewer, review };
