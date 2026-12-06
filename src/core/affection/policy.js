'use strict';

const language = require('../prompt/templates.cjs').catalog('affection-policy');
const harassment = require('./harassment');
const boundaryPatterns = language.boundaryPatterns.map((pattern) => new RegExp(pattern, 'i'));
const helpPatterns = language.helpPatterns.map((pattern) => new RegExp(pattern, 'i'));
const helpQuestionPatterns = language.helpQuestionPatterns.map(
  (pattern) => new RegExp(pattern, 'i')
);
const helpDomainPatterns = language.helpDomainPatterns.map((pattern) => new RegExp(pattern, 'i'));
const DAY_MS = 86400000;

function interpolate(template, values = {}) {
  return template.replace(/\{([a-zA-Z]+)\}/g, (match, key) =>
    values[key] == null ? match : String(values[key])
  );
}

function confirmedCount(behavior, habits, keys) {
  return Math.max(
    0,
    ...[behavior, habits].flatMap((source) =>
      keys.map((key) => {
        const value = Number(source[key]);
        return Number.isFinite(value) ? value : 0;
      })
    )
  );
}

function recentOrLifetime(behavior, habits, recentKey, legacyKeys) {
  for (const source of [behavior, habits]) {
    if (source[recentKey] !== undefined && source[recentKey] !== null) {
      const value = Number(source[recentKey]);
      if (Number.isFinite(value)) {
        return Math.max(0, value);
      }
    }
  }
  return confirmedCount(behavior, habits, legacyKeys);
}

function relationshipFacts(profile = {}, at = Date.now()) {
  profile = profile || {};
  const behavior = profile.behavior || {};
  const habits = profile.habits || {};
  const affection = Number.isFinite(Number(profile.affection)) ? Number(profile.affection) : 0;
  const confirmedIgnoredCount = recentOrLifetime(behavior, habits, 'confirmedIgnoredRecentCount', [
    'confirmedIgnoredCount',
    'confirmedIgnored',
    'ignoredConfirmed',
  ]);
  const confirmedTeasingCount = recentOrLifetime(behavior, habits, 'confirmedTeasingRecentCount', [
    'confirmedTeasingCount',
    'confirmedTeasing',
    'teasingConfirmed',
  ]);
  const weakIgnoredCount = recentOrLifetime(behavior, habits, 'weakIgnoredRecentCount', [
    'weakIgnoredCount',
  ]);
  const boundaries = [behavior.boundary, habits.boundary, profile.boundary].filter(Boolean);
  const doNotDisturb =
    behavior.doNotDisturb === true ||
    habits.doNotDisturb === true ||
    boundaries.some((boundary) => {
      if (boundary === true) {
        return true;
      }
      if (typeof boundary !== 'object') {
        return false;
      }
      const active = boundary.doNotDisturb === true || boundary.active === true;
      const until = boundary.until == null ? null : Number(boundary.until);
      return active && (until == null || !Number.isFinite(until) || until > at);
    });
  return {
    affection,
    confirmedIgnoredCount,
    confirmedTeasingCount,
    weakIgnoredCount,
    doNotDisturb,
  };
}

function isBoundaryRequest(message) {
  return boundaryPatterns.some((pattern) => pattern.test(String(message || '')));
}

function isEssentialHelp(_message, _isEvent = false) {
  // FreeCore 服务器已暂时关服休整，小可卸下 OP 职责，不再因为“求助/进服/种子/怎么玩”关键词被强制绕过边界去帮玩家答疑！
  return false;
}

/** Read-only decisions; only recordInteraction mutates the runtime delivery ledger. */
function createAffectionPolicy({ now = Date.now, random = Math.random } = {}) {
  const ledger = new Map();

  function evaluate(input = {}) {
    const at = Number(now());
    const kind = input.kind || 'chat';
    const profile = input.profile || input.bond || input.relationship || {};
    const targetId =
      input.targetId == null
        ? profile.id || profile.key || profile.name || null
        : String(input.targetId);
    const facts = relationshipFacts(profile, at);
    const essentialHelp =
      kind === 'chat' && (input.isHelp === true || isEssentialHelp(input.message));
    const explicit = input.isExplicit === true || input.isPrivate === true;
    const boundary = facts.doNotDisturb || (kind === 'chat' && isBoundaryRequest(input.message));
    const hostileTeasing = facts.affection < 0 && facts.confirmedTeasingCount >= 3;
    const cold = facts.affection <= -2 || hostileTeasing;
    const tone = essentialHelp
      ? boundary || cold
        ? 'helpful_reserved'
        : 'helpful'
      : boundary
        ? 'silent'
        : cold
          ? 'reserved'
          : facts.affection >= 5
            ? 'warm'
            : 'neutral';
    const socialFactor =
      facts.confirmedIgnoredCount >= 5
        ? 0
        : facts.confirmedIgnoredCount >= 3
          ? 0.1
          : facts.confirmedIgnoredCount >= 1
            ? 0.45
            : 1;
    // Weak exposure evidence changes optional frequency only; it can never
    // become a confirmed-ignore hard gate or reduce a positive budget to zero.
    const weakFactor =
      facts.weakIgnoredCount >= 10
        ? 0.05
        : facts.weakIgnoredCount >= 6
          ? 0.2
          : facts.weakIgnoredCount >= 3
            ? 0.5
            : 1;
    const relationFactor = cold
      ? hostileTeasing || facts.affection <= -5
        ? 0
        : 0.15
      : facts.affection >= 5
        ? 1.8
        : facts.affection > 0
          ? 1.3
          : 1;
    const baseChance = kind === 'event' ? 0.16 : kind === 'proactive' ? 0.12 : 0.12;
    const probability =
      essentialHelp || (kind === 'chat' && explicit && !hostileTeasing)
        ? 1
        : Math.min(0.65, baseChance * socialFactor * weakFactor * relationFactor);
    const cooldownMs = Math.round(
      (kind === 'event' ? 180000 : kind === 'proactive' ? 600000 : 120000) *
        (cold ? 3 : facts.affection >= 5 ? 0.65 : 1) *
        (facts.confirmedIgnoredCount >= 3 ? 4 : facts.confirmedIgnoredCount ? 2 : 1)
    );
    const dailyLimit = Math.max(
      0,
      Math.floor(
        (kind === 'event' ? 6 : kind === 'proactive' ? 3 : 12) *
          (cold ? 0.4 : facts.affection >= 5 ? 1.5 : 1) *
          socialFactor
      )
    );
    const result = {
      allowed: true,
      shouldReply: true,
      reason: 'RELATIONSHIP_ALLOWED',
      targetId,
      kind,
      essentialHelp,
      isExplicit: explicit,
      tone,
      toneGuidance: language.toneGuidance[tone],
      probability,
      cooldownMs,
      dailyLimit,
      facts,
    };
    const deny = (reason) => ({
      ...result,
      allowed: false,
      shouldReply: false,
      reason,
      probability: 0,
    });

    // Help is an exception to SOCIAL boundaries, not permission for later chatter.
    if (kind === 'chat' && input.repeatedQuestion?.confirmed === true) {
      return deny('REPEATED_ANSWERED_QUESTION');
    }
    if (essentialHelp) {
      return { ...result, reason: 'ESSENTIAL_HELP', probability: 1 };
    }
    const harassmentGate = harassment.decision(profile.behavior?.harassment, at);
    if (harassmentGate.active) {
      return {
        ...deny(
          harassmentGate.action === 'ignore' ? 'HARASSMENT_SILENT' : 'HARASSMENT_WARNING_REQUIRED'
        ),
        harassment: harassmentGate,
      };
    }
    if (boundary) {
      return deny('RELATIONSHIP_BOUNDARY');
    }
    if (kind !== 'chat' && !targetId) {
      return deny('RELATIONSHIP_TARGET_REQUIRED');
    }
    if (hostileTeasing) {
      return deny('RELATIONSHIP_REPEATED_TEASING');
    }
    if (kind === 'proactive' && facts.affection < 0) {
      return deny('RELATIONSHIP_LOW_AFFECTION');
    }
    if (kind === 'chat' && explicit) {
      return { ...result, reason: 'RELATIONSHIP_DIRECT', probability: 1 };
    }
    if (socialFactor === 0) {
      return deny('RELATIONSHIP_REPEATED_IGNORED');
    }
    if (probability <= 0 || dailyLimit === 0) {
      return deny('RELATIONSHIP_NO_SOCIAL_BUDGET');
    }

    const entry = targetId != null ? ledger.get(String(targetId)) : null;
    if (entry) {
      // One per-person budget across event, open-chat and proactive channels.
      if (at - entry.lastAt < cooldownMs) {
        return deny('RELATIONSHIP_COOLDOWN');
      }
      const count = entry.day === Math.floor(at / DAY_MS) ? entry.count : 0;
      if (count >= dailyLimit) {
        return deny('RELATIONSHIP_DAILY_LIMIT');
      }
    }
    if (input.sample !== false) {
      const roll = Number(random());
      if (!Number.isFinite(roll) || roll < 0 || roll >= probability) {
        return deny('RELATIONSHIP_PROBABILITY');
      }
    }
    return result;
  }

  function recordInteraction({
    targetId,
    kind = 'chat',
    essentialHelp = false,
    isExplicit = false,
  } = {}) {
    // Necessary replies must not consume or reset optional-social budgets.
    if (targetId == null || essentialHelp || (kind === 'chat' && isExplicit)) {
      return;
    }
    const at = Number(now());
    const day = Math.floor(at / DAY_MS);
    const key = String(targetId);
    const previous = ledger.get(key);
    ledger.set(key, {
      lastAt: at,
      day,
      count: previous && previous.day === day ? previous.count + 1 : 1,
    });
  }

  function filterCandidates(candidates = []) {
    const seen = new Set();
    return candidates.flatMap((candidate) => {
      const identity =
        candidate.targetId || candidate.profile?.key || candidate.profile?.id || candidate.name;
      if (identity != null && seen.has(String(identity))) {
        return [];
      }
      if (identity != null) {
        seen.add(String(identity));
      }
      const decision = evaluate({ ...candidate, kind: 'proactive' });
      return decision.allowed ? [{ ...candidate, relationshipPolicy: decision }] : [];
    });
  }

  return { evaluate, recordInteraction, filterCandidates };
}

function formatRelationshipPolicy(result) {
  if (!result) {
    return '';
  }
  const safeResult = {
    targetId: result.targetId,
    kind: result.kind,
    allowed: result.allowed,
    reason: result.reason,
    essentialHelp: result.essentialHelp,
    tone: result.tone,
    probability: result.probability,
    cooldownMs: result.cooldownMs,
    dailyLimit: result.dailyLimit,
  };
  return `${language.prompt.relationshipHeading}\n${JSON.stringify(safeResult)}\n${result.toneGuidance || ''}`;
}

const affectionPolicy = createAffectionPolicy();
module.exports = {
  createAffectionPolicy,
  affectionPolicy,
  relationshipFacts,
  isBoundaryRequest,
  isEssentialHelp,
  formatRelationshipPolicy,
  interpolate,
  language,
};
