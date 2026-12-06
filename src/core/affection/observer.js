const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');

const language = require('../prompt/templates.cjs').catalog('affection-observer');
const fields = ['delta', 'impression', 'styles', 'topics', 'evidence', 'teasing', 'ignored'];
const boundedText = (value, limit) =>
  typeof value === 'string' ? value.trim().slice(0, limit) : '';

function parseAssessment(raw) {
  if (typeof raw !== 'string' || raw.length > 8000) {
    return null;
  }
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  let result;
  try {
    result = JSON.parse(trimmed);
  } catch (_) {
    return null;
  }
  if (
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    Object.keys(result).some((key) => !fields.includes(key) && key !== 'uninterested') ||
    fields.some((key) => !Object.prototype.hasOwnProperty.call(result, key)) ||
    (result.uninterested !== undefined && typeof result.uninterested !== 'boolean')
  ) {
    return null;
  }
  if (
    !Number.isFinite(result.delta) ||
    typeof result.impression !== 'string' ||
    typeof result.evidence !== 'string' ||
    typeof result.teasing !== 'boolean' ||
    typeof result.ignored !== 'boolean'
  ) {
    return null;
  }
  if (
    !Array.isArray(result.styles) ||
    !Array.isArray(result.topics) ||
    [...result.styles, ...result.topics].some((x) => typeof x !== 'string')
  ) {
    return null;
  }
  return {
    delta: Math.max(-0.2, Math.min(0.2, result.delta)),
    impression: boundedText(result.impression, 100),
    styles: [...new Set(result.styles.map((x) => boundedText(x, 40)).filter(Boolean))].slice(0, 4),
    topics: [...new Set(result.topics.map((x) => boundedText(x, 40)).filter(Boolean))].slice(0, 5),
    evidence: boundedText(result.evidence, 300),
    teasing: result.teasing,
    ignored: result.ignored,
    uninterested: result.uninterested === true,
  };
}

/** JSON-only semantic observation. Call after deterministic inbound recording; this never creates a profile or changes identity. */
function createRelationshipObserver({
  store,
  completeLlm,
  now = Date.now,
  cooldownMs = language.cooldownMs,
  timeoutMs = language.timeoutMs,
  maxProfiles = 2048,
} = {}) {
  if (
    !store ||
    typeof store.getProfile !== 'function' ||
    typeof store.applyAssessment !== 'function'
  ) {
    throw new TypeError('store must expose getProfile/applyAssessment');
  }
  if (typeof completeLlm !== 'function') {
    throw new TypeError('completeLlm is required');
  }
  const cooldown = Math.max(0, Math.min(3600000, Number(cooldownMs) || 0));
  const timeout = Math.max(1, Math.min(45000, Number(timeoutMs) || language.timeoutMs));
  const records = new Map();
  async function observeTurn(input = {}) {
    const engaged = input.addressed === true || input.repliedByAssistant === true;
    if (
      !engaged ||
      typeof input.userText !== 'string' ||
      !input.userText.trim() ||
      !input.eventId
    ) {
      return { applied: false, reason: 'not-addressed-or-no-user-evidence' };
    }
    const profile = store.getProfile(input.profileKey);
    if (!profile || profile.key !== input.profileKey) {
      return { applied: false, reason: 'missing-canonical-profile' };
    }
    const key = profile.key;
    const eventId = boundedText(String(input.eventId), 200);
    const userText = boundedText(input.userText, 1200);
    const inbound =
      profile.behavior &&
      profile.behavior.recentEvidence &&
      profile.behavior.recentEvidence.find(
        (e) => e.id === `inbound:${eventId}` && e.role === 'user' && e.text === userText
      );
    if (!inbound) {
      return { applied: false, reason: 'inbound-not-recorded' };
    }
    const at = Number(now());
    if (!Number.isFinite(at)) {
      return { applied: false, reason: 'invalid-clock' };
    }
    let record = records.get(key);
    if (record && (record.inflight || record.events.has(eventId))) {
      return { applied: false, reason: 'duplicate-or-inflight' };
    }
    const isDefaultImp =
      !profile.impression ||
      /^(?:刚认识的新玩家|刚认识的普通玩家|新近活跃的同伴)$/.test(
        String(profile.impression).trim()
      );
    const effectiveCooldown = isDefaultImp ? Math.min(cooldown, 8000) : cooldown;
    if (record && at - record.lastAt < effectiveCooldown) {
      return { applied: false, reason: 'cooldown' };
    }
    if (!record) {
      record = { lastAt: -Infinity, inflight: false, events: new Set() };
    }
    record.lastAt = at;
    record.inflight = true;
    record.events.add(eventId);
    while (record.events.size > 128) {
      record.events.delete(record.events.values().next().value);
    }
    records.delete(key);
    records.set(key, record);
    while (records.size > Math.max(1, maxProfiles)) {
      records.delete(records.keys().next().value);
    }
    const assistantText = boundedText(input.assistantText, 1200);
    const recentHistory = (profile.behavior.recentEvidence || [])
      .slice(-12)
      .map(
        (e) =>
          `${e.role === 'assistant' ? __lang('m_e881b12deb59') : __lang('m_e7c31937dbde')}: ${boundedText(e.text, 160)}`
      );
    const messages = [
      { role: 'system', content: language.system },
      {
        role: 'user',
        content: JSON.stringify({
          userText,
          assistantText,
          addressed: input.addressed === true,
          repliedByAssistant: input.repliedByAssistant === true,
          isHelp: input.isHelp === true,
          conversationId: boundedText(input.conversationId, 160),
          existingImpression: boundedText(profile.impression, 300),
          recentHistory,
          recentDirectedTurns: profile.behavior.recentEvidence
            .filter(
              (e) =>
                e.role === 'user' &&
                e.type === 'interaction' &&
                e.addressed === true &&
                !e.essentialHelp &&
                !e.hasImage &&
                e.conversationId === input.conversationId &&
                e.at >= at - 600000 &&
                e.at <= at
            )
            .slice(-6)
            .map((e) => e.text),
        }),
      },
    ];
    const turnTimeout = input.disinterestCheck === true ? Math.min(timeout, 3500) : timeout;
    let timer;
    try {
      const raw = await Promise.race([
        Promise.resolve().then(() =>
          completeLlm(messages, 1, {
            maxTokens: 600,
            timeout: turnTimeout,
            totalTimeoutMs: turnTimeout,
            temperature: 0.1,
            thinking: false,
            purpose: 'relationship-observer',
          })
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), turnTimeout);
        }),
      ]);
      const assessment = parseAssessment(raw);
      if (!assessment) {
        return { applied: false, reason: raw === null ? 'timeout-or-empty' : 'invalid-json' };
      }
      const hasExactQuote = Boolean(
        assessment.evidence &&
        (userText.includes(assessment.evidence) ||
          userText.replace(/\s+/g, '').includes(assessment.evidence.replace(/\s+/g, '')))
      );
      if (!hasExactQuote) {
        if (
          assessment.impression &&
          !assessment.teasing &&
          !assessment.ignored &&
          !(assessment.delta < 0)
        ) {
          assessment.evidence = userText.slice(0, 120);
        } else {
          return { applied: false, reason: 'ungrounded-evidence' };
        }
      }
      const fresh = store.getProfile(key);
      if (
        !fresh ||
        fresh.key !== key ||
        JSON.stringify(fresh.identities) !== JSON.stringify(profile.identities)
      ) {
        return { applied: false, reason: 'identity-changed' };
      }
      if (
        fresh.impression !== profile.impression ||
        fresh.relationship.lastImpressionAt !== profile.relationship.lastImpressionAt
      ) {
        return { applied: false, reason: 'summary-changed' };
      }
      const result = store.applyAssessment(key, {
        userText,
        assistantText,
        eventId,
        addressed: input.addressed === true,
        repliedByAssistant: input.repliedByAssistant === true,
        conversationId: boundedText(input.conversationId, 160),
        assessment,
      });
      return result && !result.ignored && !result.duplicate
        ? {
            applied: true,
            reason: 'applied',
            profile: result.profile,
            assessment,
            delta: result.delta,
          }
        : { applied: false, reason: 'store-declined' };
    } catch (_) {
      return { applied: false, reason: 'assessment-failed' };
    } finally {
      clearTimeout(timer);
      record.inflight = false;
    }
  }
  return { observeTurn };
}

let defaultObserver;
function observeTurn(input) {
  if (!defaultObserver) {
    defaultObserver = createRelationshipObserver({
      store: require('./index'),
      completeLlm: (...args) => require('../../client/llm').completeLlm(...args),
    });
  }
  return defaultObserver.observeTurn(input);
}
module.exports = { createRelationshipObserver, observeTurn, parseAssessment };
