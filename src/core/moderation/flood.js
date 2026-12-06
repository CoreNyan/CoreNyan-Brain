const __channel = require('../../shared.cjs').channel;
('use strict');
const language = require('../prompt/templates.cjs').catalog('flood-review');
const REPORT = __channel('agent:qq:flood:report');
const OUTBOUND = __channel('agent:qq:outbound');
const MAX_BAN = 2505600;
const CATEGORIES = ['repeated_text', 'meaningless_characters', 'mention_flood', 'image_flood'];
const recentFloodReports = new Map(); // reportId -> { groupId, userId, messages, reason, decision, at }
const recentFloodMutes = new Map(); // `${groupId}:${userId}` -> { reportId, category, duration, reason, messages, at }
const id = (value) => typeof value === 'string' && /^[1-9]\d{4,11}$/.test(value);
const mid = (value) =>
  typeof value === 'string' && /^-?[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
function getFloodReportContext(reportId, groupId, userId) {
  if (reportId && recentFloodReports.has(reportId)) {
    return recentFloodReports.get(reportId);
  }
  if (groupId && userId) {
    return recentFloodMutes.get(`${groupId}:${userId}`) || null;
  }
  return null;
}
function isRecentlyFloodMuted(groupId, userId, windowMs = 60000) {
  const entry = recentFloodMutes.get(`${groupId}:${userId}`);
  return !!(entry && Date.now() - entry.at <= windowMs);
}
function validReport(report, now) {
  if (
    !report ||
    report.version !== 1 ||
    report.source !== 'qqbot_live_window' ||
    typeof report.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(report.id) ||
    !id(report.groupId) ||
    !id(report.userId) ||
    !Number.isFinite(report.createdAt) ||
    !Number.isFinite(report.expiresAt) ||
    report.createdAt > now + 5000 ||
    report.createdAt < now - 120000 ||
    report.expiresAt < now ||
    report.expiresAt > report.createdAt + 120000 ||
    !Number.isInteger(report.threshold) ||
    report.threshold < 2 ||
    report.threshold > 39 ||
    !Number.isInteger(report.windowSeconds) ||
    report.windowSeconds < 10 ||
    report.windowSeconds > 300 ||
    !Array.isArray(report.messages) ||
    report.messages.length <= report.threshold ||
    report.messages.length > 40 ||
    new Set(report.messages.map((r) => r?.messageId)).size !== report.messages.length ||
    !Array.isArray(report.context) ||
    report.context.length > 20
  ) {
    return false;
  }
  return report.messages.every(
    (r) =>
      r &&
      r.userId === report.userId &&
      mid(r.messageId) &&
      typeof r.text === 'string' &&
      r.text.length <= 600 &&
      Number.isFinite(r.receivedAt) &&
      r.receivedAt >= report.createdAt - report.windowSeconds * 1000 &&
      r.receivedAt <= report.createdAt &&
      Number.isInteger(r.imageCount) &&
      r.imageCount >= 0 &&
      r.imageCount <= 100 &&
      typeof r.isAtBot === 'boolean'
  );
}
function parseDecision(text, report) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const keys = ['decision', 'category', 'duration_seconds', 'evidence_message_ids', 'reason'];
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((k) => !keys.includes(k)) ||
    typeof value.reason !== 'string' ||
    !value.reason.trim() ||
    value.reason.length > 200 ||
    !Array.isArray(value.evidence_message_ids)
  ) {
    return null;
  }
  if (value.decision === 'allow') {
    return value.category === 'none' && value.duration_seconds === 0 ? value : null;
  }
  if (
    value.decision !== 'mute' ||
    !CATEGORIES.includes(value.category) ||
    !Number.isInteger(value.duration_seconds) ||
    value.duration_seconds < 1 ||
    value.duration_seconds > MAX_BAN ||
    value.evidence_message_ids.length > 40 ||
    new Set(value.evidence_message_ids).size < 3 ||
    value.evidence_message_ids.some((m) => !report.messages.some((r) => r.messageId === m))
  ) {
    return null;
  }
  const prior = report.priorViolations?.[value.category];
  const count =
    Number.isInteger(prior?.acknowledgedCount) && prior.acknowledgedCount >= 0
      ? prior.acknowledgedCount
      : 0;
  const maxDuration = count < 2 ? 86400 : Math.min(MAX_BAN, 86400 * 2 ** Math.min(5, count - 1));
  if (value.duration_seconds > maxDuration || report.ledgerHealthy !== true) {
    return null;
  }
  return value;
}
function createFloodReviewer({ complete, publish, now = Date.now, logger = () => {} }) {
  const seen = new Map();
  let active = 0;
  async function review(report) {
    if (!validReport(report, now()) || seen.has(report.id) || active >= 2) {
      return { applied: false, reason: 'INVALID_DUPLICATE_OR_BUSY' };
    }
    seen.set(report.id, now());
    for (const [key, at] of seen) {
      if (at < now() - 600000) {
        seen.delete(key);
      }
    }
    while (seen.size > 2000) {
      seen.delete(seen.keys().next().value);
    }
    active++;
    try {
      const acknowledgedHistory = Object.entries(report.priorViolations || {}).filter(
        ([category]) => CATEGORIES.includes(category)
      );
      const overallPrior = {
        acknowledgedCount: acknowledgedHistory.reduce(
          (n, [, v]) =>
            n +
            (Number.isInteger(v?.acknowledgedCount) && v.acknowledgedCount > 0
              ? v.acknowledgedCount
              : 0),
          0
        ),
        categories: acknowledgedHistory
          .filter(([, v]) => v?.acknowledgedCount > 0)
          .map(([category, v]) => ({
            category,
            count: v.acknowledgedCount,
            previous: v.previous || [],
          })),
        crossCategoryCapSeconds: 86400,
      };
      const input = {
        groupId: report.groupId,
        userId: report.userId,
        windowSeconds: report.windowSeconds,
        threshold: report.threshold,
        overallPrior,
        messages: report.messages,
        context: report.context,
        priorViolations: report.priorViolations,
        ledgerHealthy: report.ledgerHealthy,
      };
      const result = await complete(
        [
          {
            role: 'user',
            content:
              language.contract +
              require('../prompt/templates.cjs').render('moderation/flood-input-label.txt') +
              JSON.stringify(input),
          },
        ],
        1,
        {
          purpose: 'flood-review',
          maxTokens: 1000,
          timeout: 20000,
          totalTimeoutMs: 40000,
          thinking: false,
          temperature: 0.1,
        }
      );
      if (result.status !== 'ok' || now() > report.expiresAt) {
        return { applied: false, reason: result.code || 'EXPIRED' };
      }
      const decision = parseDecision(result.text, report);
      if (!decision) {
        logger(`[Flood] Invalid decision report=${report.id}; no punishment.`);
        return { applied: false, reason: 'INVALID_DECISION' };
      }
      if (decision.decision === 'mute') {
        const summaryEntry = {
          reportId: report.id,
          groupId: report.groupId,
          userId: report.userId,
          category: decision.category,
          duration: decision.duration_seconds,
          reason: decision.reason,
          messages: (report.messages || [])
            .slice(-6)
            .map((m) => String(m?.text || '').slice(0, 120))
            .filter(Boolean),
          at: now(),
        };
        recentFloodReports.set(report.id, summaryEntry);
        recentFloodMutes.set(`${report.groupId}:${report.userId}`, summaryEntry);
        while (recentFloodReports.size > 200) {
          recentFloodReports.delete(recentFloodReports.keys().next().value);
        }
        while (recentFloodMutes.size > 200) {
          recentFloodMutes.delete(recentFloodMutes.keys().next().value);
        }
        try {
          const { messageBufferManager } = require('../pipeline/buffer');
          messageBufferManager.dropPendingSenderMessages(
            `qq_group_${report.groupId}`,
            report.userId,
            'FLOOD_MUTE_DECIDED'
          );
        } catch {
          /* ignore */
        }
      }
      publish(OUTBOUND, {
        target_type: 'flood_decision',
        report_id: report.id,
        group_id: report.groupId,
        user_id: report.userId,
        decision: decision.decision,
        category: decision.category,
        duration: decision.duration_seconds,
        evidence_message_ids: decision.evidence_message_ids,
        reason: decision.reason,
      });
      logger(
        `[Flood] decision=${decision.decision} group=${report.groupId} user=${report.userId} category=${decision.category} duration=${decision.duration_seconds} reason=${JSON.stringify(decision.reason)}; awaiting gateway validation.`
      );
      return { applied: true, decision };
    } catch {
      return { applied: false, reason: 'UNAVAILABLE' };
    } finally {
      active--;
    }
  }
  return { review };
}
function initFloodReviewer(redisClient) {
  const reviewer = createFloodReviewer({
    complete: require('../../client/llm').completeLlmResult,
    publish: (...args) => redisClient.publish(...args),
    logger: require('../../utils/logger').log,
  });
  redisClient.subscribe(REPORT, (report) => {
    void reviewer.review(report);
  });
  return reviewer;
}
module.exports = {
  createFloodReviewer,
  initFloodReviewer,
  parseDecision,
  validReport,
  REPORT,
  getFloodReportContext,
  isRecentlyFloodMuted,
};
