const __channel = require('../../shared.cjs').channel;
('use strict');
const language = require('../prompt/templates.cjs').catalog('flood-reminder');
const RESULT = __channel('agent:qq:flood:confirmed');
function parseReply(raw) {
  let d;
  try {
    d = JSON.parse(raw);
  } catch {
    return '';
  }
  if (!d || Array.isArray(d) || Object.keys(d).length !== 1 || typeof d.reply !== 'string') {
    return '';
  }
  const reply = d.reply.trim();
  if (
    !reply ||
    reply.length > 240 ||
    /[\r\n\x00-\x1f\[\]{}<>@＠`#]|\d{5,}/u.test(reply) ||
    require('../pipeline/sanitizer').containsInternalContext(reply)
  ) {
    return '';
  }
  return reply;
}
function createFloodReminder({
  complete,
  publish,
  now = Date.now,
  readStyle = () => '',
  logger = () => {},
}) {
  const seen = new Map();
  let active = 0;
  async function receive(p) {
    if (
      !p ||
      p.source !== 'qqbot_readback' ||
      !/^[a-f0-9-]{36}$/.test(p.id || '') ||
      !/^[1-9]\d{4,11}$/.test(p.groupId || '') ||
      !/^[1-9]\d{4,11}$/.test(p.userId || '') ||
      !Number.isInteger(p.duration) ||
      p.duration < 1 ||
      p.duration > 2505600 ||
      !Number.isFinite(p.confirmedAt) ||
      p.confirmedAt > now() + 5000 ||
      now() - p.confirmedAt > 30000 ||
      !Number.isFinite(p.mutedUntil) ||
      p.mutedUntil <= now() ||
      seen.has(p.id) ||
      active >= 2
    ) {
      return false;
    }
    seen.set(p.id, now());
    while (seen.size > 2000) {
      seen.delete(seen.keys().next().value);
    }
    active++;
    try {
      let floodCtx = null;
      let recentDialogue = [];
      try {
        const { getFloodReportContext } = require('./flood');
        floodCtx = getFloodReportContext(p.id, p.groupId, p.userId);
        const { getHistory, messageBufferManager } = require('../pipeline/buffer');
        if (
          messageBufferManager &&
          typeof messageBufferManager.dropPendingSenderMessages === 'function'
        ) {
          messageBufferManager.dropPendingSenderMessages(
            `qq_group_${p.groupId}`,
            p.userId,
            'FLOOD_REMINDER_CONFIRMED'
          );
        }
        const { getHistory: loadConvHistory } = require('../memory/working-memory');
        const rows = loadConvHistory(`qq_group_${p.groupId}`) || [];
        recentDialogue = rows.slice(-4).map((r) => ({
          role: r.role === 'assistant' ? 'corenyan_just_replied' : 'group_user',
          text: String(r.content || '').slice(0, 140),
        }));
      } catch {
        /* optional context */
      }
      const payload = {
        durationSeconds: p.duration,
        remainingSeconds: Math.floor((p.mutedUntil - now()) / 1000),
        category: p.category,
        ...(floodCtx?.messages?.length ? { userSpammedMessages: floodCtx.messages } : {}),
        ...(recentDialogue.length ? { recentConversation: recentDialogue } : {}),
      };
      const result = await complete(
        [
          {
            role: 'system',
            content: require('../prompt/templates.cjs').render('moderation/flood-reminder.txt', {
              'doc-persona-style.md': readStyle().slice(0, 12000),
            }),
          },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        1,
        {
          purpose: 'flood-reminder',
          maxTokens: 260,
          thinking: false,
          temperature: 0.8,
          timeout: 12000,
          totalTimeoutMs: 12000,
        }
      );
      const reply = result?.status === 'ok' ? parseReply(result.text) : '';
      if (!reply || p.mutedUntil <= now()) {
        return false;
      }
      publish(__channel('agent:qq:outbound'), {
        target_type: 'flood_reminder',
        report_id: p.id,
        group_id: p.groupId,
        user_id: p.userId,
        reply,
      });
      try {
        const { appendHistory } = require('../memory/working-memory');
        appendHistory(`qq_group_${p.groupId}`, null, [
          {
            content: reply,
            replyTo: { platform: 'qq', senderId: String(p.userId), transportKey: `qq:${p.userId}` },
          },
        ]);
      } catch {
        /* ignore */
      }
      logger(`[FloodReminder] generated report=${p.id}; awaiting one-shot gateway delivery.`);
      return true;
    } catch {
      return false;
    } finally {
      active--;
    }
  }
  return { receive };
}
function initFloodReminder(redisClient) {
  const reminder = createFloodReminder({
    complete: (...args) => require('../../client/llm').completeLlmResult(...args),
    publish: (...args) => redisClient.publish(...args),
    readStyle: require('../affection/warning-reply').readPersonaStyle,
    logger: require('../../utils/logger').log,
  });
  redisClient.subscribe(RESULT, (packet) => {
    void reminder.receive(packet);
  });
  return reminder;
}
module.exports = { RESULT, createFloodReminder, initFloodReminder, parseReply };
